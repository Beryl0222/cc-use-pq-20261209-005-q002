import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { checksum, count, day, distinct, id, language, list, note, object, order } from "./fields.js";
import { need, IntakeError, Reader, type Range, type Record as WireRecord } from "./wire.js";
import type { Provenance } from "./declaration.js";
import type { Scope } from "./scope.js";
import type { Ledger, Accepted } from "./ledger.js";
import type { Intake } from "./input.js";
import { request, type Request } from "./cards.js";

/*
 * 展签台的分装 / 合并办结层。
 *
 * 原始来件（Ledger 中的 sample 记录）是母样根节点；分装说明序列里的
 * claim / split / merge 记录在 pack 批次封口时原子生效：
 *   - claim  登记第一场已经领过展签的份额，重量冻结在原凭证上，不参与再分装；
 *   - split  把母样余额切成若干新包装，重量沿组成边移动；
 *   - merge  把两个（或多个）来源节点的分量合成一个合并样，只有所有来源
 *            能核对为 Scope 中同一可用称谓时才允许领新展签；核查中不得
 *            继承任何一份原料的称谓。
 * 任何未封口 / 残缺 / 校验失败的整项操作都不改变余额。
 */

export interface PackLabel {
  locale:string;
  name:string;
}

export interface PackOpen {
  type:"pack-open";
  id:string;
  desk:string;
  source:string;
  at:string;
  version:number;
}

export interface PackClaim {
  type:"claim";
  id:string;
  at:string;
  source:string;
  booth:string;
  lot:string;
  grams:number;
  locale:string;
  name:string;
  voucher:string|null;
}

export interface ComponentRef {
  source:string;
  booth:string;
  lot:string;
  grams:number;
}

export interface NodeRef {
  source:string;
  booth:string;
  lot:string;
}

export interface PackageSpec {
  id:string;
  booth:string;
  grams:number;
  labels:PackLabel[]|null;
  check:"auto"|"pending";
}

export interface PackSplit {
  type:"split";
  id:string;
  at:string;
  parent:NodeRef;
  packages:PackageSpec[];
}

export interface PackMerge {
  type:"merge";
  id:string;
  at:string;
  package:PackageSpec & {components:ComponentRef[]};
}

export interface PackSeal {
  type:"pack-seal";
  id:string;
  expected:number;
}

export type PackEntry = PackClaim|PackSplit|PackMerge;
export type PackMessage = PackOpen|PackEntry|PackSeal;

export interface Located<T> {
  value:T;
  proof:Provenance;
}

export interface PackPacket {
  start:Located<PackOpen>;
  records:Located<PackEntry>[];
  end:Located<PackSeal>;
  bytes:Range;
}

export type Designation = "verified"|"checking"|"mismatch";
export type NodeKind = "original"|"package";

export interface ComponentTrace extends ComponentRef {
  kind:NodeKind;
  origin:string|null;
  proof:Provenance;
}

export interface NodeState {
  key:string;
  source:string;
  booth:string;
  lot:string;
  kind:NodeKind;
  registered:number;
  claimed:number;
  movedOut:number;
  origin:string|null;
  product:string|null;
  designation:Designation;
  labels:PackLabel[]|null;
  bornAt:string;
  batch:string;
  proof:Provenance;
  withdrawnAt:string|null;
}

export interface ClaimRow {
  id:string;
  at:string;
  node:string;
  source:string;
  booth:string;
  lot:string;
  grams:number;
  locale:string;
  name:string;
  voucher:string|null;
  proof:Provenance;
  originalProof:Provenance;
}

export interface AllocationEdge {
  from:string;
  to:string;
  grams:number;
  operation:string;
  operationType:"split"|"merge";
  at:string;
  proof:Provenance;
}

export interface PackageRow extends NodeState {
  components:ComponentTrace[];
  operation:{id:string;type:"split"|"merge";at:string;batch:string;proof:Provenance};
}

export interface PackReceipt {
  identity:string;
  source:string;
  id:string;
  desk:string;
  at:string;
  version:number;
  range:Range;
  semantic:string;
  status:"accepted"|"duplicate";
  documents:Provenance[];
}

export interface BalanceRow {
  key:string;
  source:string;
  booth:string;
  lot:string;
  kind:NodeKind;
  registered:number;
  claimed:number;
  movedOut:number;
  available:number;
  origin:string|null;
  product:string|null;
  designation:Designation;
  bornAt:string;
  withdrawnAt:string|null;
}

const keyOf=(source:string,booth:string,lot:string)=>[source,booth,lot].join("/");
export const nodeKey=(ref:NodeRef)=>keyOf(ref.source,ref.booth,ref.lot);
export const availableOf=(node:NodeState)=>node.registered-node.claimed-node.movedOut;

function packObject(raw:unknown,allowed:readonly string[],at:number):Record<string,unknown> {
  need(raw!==null&&typeof raw==="object"&&!Array.isArray(raw),"fields",at,"分装声明需要一条登记对象");
  const row=raw as Record<string,unknown>;
  for(const name of Object.keys(row)) need(allowed.includes(name),"fields",at,"分装声明存在未知或多余字段："+name);
  return row;
}

function required(row:Record<string,unknown>,name:string,at:number):unknown {
  need(Object.hasOwn(row,name),"fields",at,"分装声明缺少字段："+name);
  return row[name];
}

function packLabels(raw:unknown,at:number):PackLabel[] {
  const rows=list(raw,16,"labels",at).map(item=>{
    const row=packObject(item,["locale","name"],at);
    return {locale:language(required(row,"locale",at),at),name:note(required(row,"name",at),"name",120,at)};
  });
  need(rows.length,"labels",at,"至少登记一个语言的称谓");
  return distinct(rows,row=>row.locale,"labels",at);
}

function nodeRef(raw:unknown,at:number):NodeRef {
  const row=packObject(raw,["source","booth","lot"],at);
  return {
    source:id(required(row,"source",at),"source",at),
    booth:id(required(row,"booth",at),"booth",at),
    lot:id(required(row,"lot",at),"lot",at),
  };
}

function component(raw:unknown,at:number):ComponentRef {
  const row=packObject(raw,["source","booth","lot","grams"],at);
  return {
    source:id(required(row,"source",at),"source",at),
    booth:id(required(row,"booth",at),"booth",at),
    lot:id(required(row,"lot",at),"lot",at),
    grams:count(required(row,"grams",at),"grams",1,1_000_000,at),
  };
}

function packageSpec(raw:unknown,at:number,withComponents:boolean):PackageSpec & {components?:ComponentRef[]} {
  const allowed=withComponents?["id","booth","grams","components","labels","check"]:["id","booth","grams","labels"];
  const row=packObject(raw,allowed,at);
  const checkRaw=row.check===undefined?"auto":row.check;
  need(checkRaw==="auto"||checkRaw==="pending","pack_check",at,"称谓核查状态只能是 auto 或 pending");
  const spec:PackageSpec & {components?:ComponentRef[]}={
    id:id(required(row,"id",at),"package",at),
    booth:id(required(row,"booth",at),"booth",at),
    grams:count(required(row,"grams",at),"grams",1,1_000_000,at),
    labels:row.labels===undefined?null:packLabels(row.labels,at),
    check:checkRaw,
  };
  if(withComponents){
    const components=distinct(list(required(row,"components",at),64,"components",at).map(item=>component(item,at)),
      nodeKey,"components",at);
    need(components.length>=2,"merge_components",at,"合并样至少由两个来源组成");
    const sum=components.reduce((total,item)=>total+item.grams,0);
    need(sum===spec.grams,"pack_weight",at,"合并样净重必须等于各来源分量之和");
    spec.components=components;
  }
  return spec;
}

export function fromPackRecord(record:WireRecord):Located<PackMessage> {
  const at=record.body.from;
  const raw=record.value as {type?:unknown}|null;
  const type=raw?.type;
  let value:PackMessage;
  switch(type){
    case "pack-open":{
      const row=packObject(raw,["type","id","desk","source","at","version"],at);
      value={type:"pack-open",
        id:id(required(row,"id",at),"pack",at),desk:id(required(row,"desk",at),"desk",at),
        source:id(required(row,"source",at),"source",at),at:day(required(row,"at",at),at),
        version:count(required(row,"version",at),"version",1,1_000_000,at)};
      break;
    }
    case "claim":{
      const row=packObject(raw,["type","id","at","source","booth","lot","grams","locale","name","voucher"],at);
      const voucherRaw=row.voucher;
      value={type,id:id(required(row,"id",at),"claim",at),at:day(required(row,"at",at),at),
        source:id(required(row,"source",at),"source",at),booth:id(required(row,"booth",at),"booth",at),
        lot:id(required(row,"lot",at),"lot",at),grams:count(required(row,"grams",at),"grams",1,1_000_000,at),
        locale:language(required(row,"locale",at),at),name:note(required(row,"name",at),"name",120,at),
        voucher:voucherRaw===undefined||voucherRaw===null?null:checksum(voucherRaw,at)};
      break;
    }
    case "split":{
      const row=packObject(raw,["type","id","at","parent","packages"],at);
      const parent=nodeRef(required(row,"parent",at),at);
      const packages=distinct(list(required(row,"packages",at),200,"packages",at)
        .map(item=>packageSpec(item,at,false)),spec=>spec.id,"packages",at);
      need(packages.length,"packages",at,"分装说明至少包含一个新包装");
      value={type,id:id(required(row,"id",at),"split",at),at:day(required(row,"at",at),at),parent,packages};
      break;
    }
    case "merge":{
      const row=packObject(raw,["type","id","at","package"],at);
      const pkg=packageSpec(required(row,"package",at),at,true) as PackageSpec & {components:ComponentRef[]};
      value={type,id:id(required(row,"id",at),"merge",at),at:day(required(row,"at",at),at),package:pkg};
      break;
    }
    case "pack-seal":{
      const row=packObject(raw,["type","id","expected"],at);
      value={type:"pack-seal",id:id(required(row,"id",at),"pack",at),
        expected:count(required(row,"expected",at),"expected",0,2048,at)};
      break;
    }
    default:
      need(false,"pack_type",at,"未知的分装声明种类："+String(type));
  }
  return {value,proof:{range:record.bytes,body:record.body,hash:record.hash}};
}

export class PackAssembly {
  private active:Located<PackOpen>|undefined;
  private records:Located<PackEntry>[]=[];
  private packets=0;

  constructor(private readonly received:(packet:PackPacket)=>void) {}

  get count(){ return this.packets; }

  push(raw:WireRecord){
    const {value,proof}=fromPackRecord(raw);
    const at=proof.range.from;
    if(value.type==="pack-open"){
      need(!this.active,"pack_open",at,"上一份分装说明仍未封口");
      this.active={value,proof};
      this.records=[];
      return;
    }
    const start=this.active;
    need(start,"pack_open",at,"分装声明需要先建立 pack-open");
    if(value.type==="claim"||value.type==="split"||value.type==="merge"){
      need(this.records.length<2048,"pack_entries",at,"分装批次条目超过容量");
      this.records.push({value,proof});
      return;
    }
    need(value.id===start.value.id,"pack_batch",at,"封口与分装批次编号不符");
    need(value.expected===this.records.length,"pack_count",at,"封口计数与分装记录数不一致");
    this.received({start,records:this.records,end:{value,proof},
      bytes:{from:start.proof.range.from,to:proof.range.to}});
    this.packets++;
    this.active=undefined;
    this.records=[];
  }

  finish(at:number){
    need(!this.active,"pack_truncated",at,"文件结束时分装批次尚未封口");
  }
}

function sortLabels(labels:PackLabel[]|null):PackLabel[]|null {
  return labels?[...labels].sort((a,b)=>order(a.locale,b.locale)):null;
}

function semantic(packet:PackPacket):string {
  const records=packet.records.map(row=>{
    const v=row.value;
    if(v.type==="split") return {...v,packages:v.packages.map(p=>({...p,labels:sortLabels(p.labels)}))};
    if(v.type==="merge") return {...v,package:{...v.package,labels:sortLabels(v.package.labels)}};
    return v;
  });
  return createHash("sha256").update(JSON.stringify([packet.start.value,records,packet.end.value])).digest("hex");
}

function publicNode(node:NodeState):BalanceRow {
  return {key:node.key,source:node.source,booth:node.booth,lot:node.lot,kind:node.kind,
    registered:node.registered,claimed:node.claimed,movedOut:node.movedOut,available:availableOf(node),
    origin:node.origin,product:node.product,designation:node.designation,bornAt:node.bornAt,
    withdrawnAt:node.withdrawnAt};
}

export class PackLedger {
  private nodeMap=new Map<string,NodeState>();
  private edges:AllocationEdge[]=[];
  private claimRows:ClaimRow[]=[];
  private packageRows:PackageRow[]=[];
  private history:PackReceipt[]=[];
  private readonly identities=new Map<string,string>();
  private readonly sequence=new Map<string,{version:number;date:string}>();
  private latestDate="";

  constructor(readonly scope:Scope,private readonly original:Ledger) {
    for(const item of original.items()) this.seedOriginal(item);
  }

  private seedOriginal(item:Accepted){
    const sample=item.value;
    const key=keyOf(item.source,sample.booth,sample.lot);
    this.nodeMap.set(key,{
      key,source:item.source,booth:sample.booth,lot:sample.lot,kind:"original",
      registered:sample.grams,claimed:0,movedOut:0,
      origin:sample.origin,product:sample.product,designation:"verified",
      labels:sample.labels.map(label=>({locale:label.locale,name:label.name})),
      bornAt:item.when,batch:item.batch,proof:item.proof,
      withdrawnAt:item.withdrawal?.when??null,
    });
  }

  nodes():NodeState[] { return [...this.nodeMap.values()]; }
  packages():PackageRow[] { return [...this.packageRows]; }
  claims():ClaimRow[] { return [...this.claimRows]; }
  records():PackReceipt[] { return [...this.history]; }
  get(key:string):NodeState|undefined { return this.nodeMap.get(key); }

  digest():string {
    return createHash("sha256").update(JSON.stringify(this.canonical())).digest("hex");
  }

  /**
   * 余额核对指纹：只覆盖余额状态与“每个包装涉及哪些原来件”的结构出处，
   * 不含分装说明自身的字节范围/哈希，因此重发、换排版或换分块读入都能复算一致。
   * 逐字节凭证由 report() 的 proof 与回执 seal 另行绑定。
   */
  balanceDigest():string {
    const state={
      scope:this.scope.digest,
      nodes:[...this.nodeMap.values()].map(node=>({
        key:node.key,kind:node.kind,registered:node.registered,claimed:node.claimed,
        movedOut:node.movedOut,available:availableOf(node),origin:node.origin,
        designation:node.designation,labels:sortLabels(node.labels),
      })).sort((a,b)=>order(a.key,b.key)),
      packages:this.packageRows.map(row=>({
        key:row.key,id:row.lot,booth:row.booth,grams:row.registered,origin:row.origin,
        designation:row.designation,labels:sortLabels(row.labels),
        components:row.components.map(c=>({source:c.source,booth:c.booth,lot:c.lot,
          grams:c.grams,kind:c.kind,origin:c.origin}))
          .sort((a,b)=>order(a.source,b.source)||order(a.lot,b.lot)),
      })).sort((a,b)=>order(a.key,b.key)),
      claims:this.claimRows.map(row=>({node:row.node,grams:row.grams,locale:row.locale,name:row.name}))
        .sort((a,b)=>order(a.node,b.node)||order(a.locale,b.locale)),
    };
    return createHash("sha256").update(JSON.stringify(state)).digest("hex");
  }

  private canonical(){
    return {
      scope:this.scope.digest,
      nodes:[...this.nodeMap.values()].map(publicNode).sort((a,b)=>order(a.key,b.key)),
      packages:this.packageRows.map(row=>({
        key:row.key,id:row.lot,source:row.source,booth:row.booth,grams:row.registered,
        origin:row.origin,product:row.product,designation:row.designation,labels:row.labels,
        available:availableOf(row),components:row.components,operation:row.operation,proof:row.proof,
      })).sort((a,b)=>order(a.key,b.key)),
      claims:this.claimRows.map(row=>({id:row.id,node:row.node,grams:row.grams,locale:row.locale,name:row.name,
        voucher:row.voucher,at:row.at,proof:row.proof})).sort((a,b)=>order(a.id,b.id)),
      edges:this.edges.map(edge=>({from:edge.from,to:edge.to,grams:edge.grams,operation:edge.operation,
        operationType:edge.operationType,at:edge.at,proof:edge.proof}))
        .sort((a,b)=>order(a.at,b.at)||a.proof.range.from-b.proof.range.from),
      receipts:this.history.map(row=>({identity:row.identity,source:row.source,id:row.id,desk:row.desk,
        at:row.at,version:row.version,status:row.status,semantic:row.semantic,range:row.range})),
    };
  }

  report(extra:Record<string,unknown>={}){
    const canonical=this.canonical();
    return {schema:1,...canonical,digest:createHash("sha256").update(JSON.stringify(canonical)).digest("hex"),...extra};
  }

  private resolve(ref:NodeRef,draft:Map<string,NodeState>,at:number):NodeState {
    const node=draft.get(nodeKey(ref));
    need(node,"pack_node",at,"分装引用的原来件或已建包装不存在："+nodeKey(ref));
    need(!node.withdrawnAt||node.withdrawnAt>=(this.currentDate??"9999"),"lot_state",at,"已撤样的来源不能继续分装移动");
    return node;
  }

  private currentDate:string|undefined;

  accept(packet:PackPacket){
    const start=packet.start.value;
    const offset=packet.bytes.from;
    need(this.history.length<4000,"pack_limit",offset,"分装指令批次数量超过限制");
    this.scope.source(start.source,offset);
    const signature=semantic(packet);
    const identity=start.source+"/"+start.id;
    const previous=this.identities.get(identity);
    const receipt:PackReceipt={identity,source:start.source,id:start.id,desk:start.desk,at:start.at,
      version:start.version,range:packet.bytes,semantic:signature,
      documents:[packet.start.proof,...packet.records.map(row=>row.proof),packet.end.proof],
      status:"accepted"};
    if(previous!==undefined){
      need(previous===signature,"pack_conflict",offset,"同一分装说明的内容发生变化");
      this.history.push({...receipt,status:"duplicate"});
      return;
    }
    const recent=this.sequence.get(start.source);
    need(!recent||recent.version<start.version&&recent.date<=start.at,"sequence",offset,
      "分装批次版次或声明日期倒退");
    need(this.latestDate<=start.at,"calendar_order",offset,"分装批次日期早于上一份已确认指令");

    // 整批草稿：任一条记录失败都不提交，余额保持操作前状态。
    this.currentDate=start.at;
    const draft=new Map<string,NodeState>([...this.nodeMap].map(([key,node])=>[key,{...node,
      labels:node.labels?node.labels.map(label=>({...label})):null}]));
    const edges=[...this.edges];
    const claims=[...this.claimRows];
    const packages=[...this.packageRows];
    try{
      for(const row of packet.records){
        const entry=row.value;
        const at=row.proof.range.from;
        if(entry.type==="claim") this.applyClaim(entry,row.proof,draft,claims);
        else if(entry.type==="split") this.applySplit(entry,row.proof,start,draft,edges,packages,at);
        else this.applyMerge(entry,row.proof,start,draft,edges,packages,at);
      }
    }catch(error){
      this.currentDate=undefined;
      throw error;
    }
    this.currentDate=undefined;
    this.nodeMap=draft;
    this.edges=edges;
    this.claimRows=claims;
    this.packageRows=packages;
    this.latestDate=start.at;
    this.sequence.set(start.source,{version:start.version,date:start.at});
    this.identities.set(identity,signature);
    this.history.push(receipt);
  }

  private applyClaim(entry:PackClaim,proof:Provenance,draft:Map<string,NodeState>,claims:ClaimRow[]){
    const at=proof.range.from;
    const key=keyOf(entry.source,entry.booth,entry.lot);
    const node=draft.get(key);
    need(node&&node.kind==="original","pack_node",at,"领签份额只能登记在原始来件批号上："+key);
    need(!node.withdrawnAt||node.withdrawnAt>entry.at,"lot_state",at,"已撤样的原来件不能登记已领份额");
    need(node.claimed+entry.grams<=node.registered,"pack_claim_capacity",at,
      "已领展签份额超过该原来件净重");
    const matched=node.labels?.some(label=>label.locale===entry.locale&&label.name===entry.name)??false;
    need(matched,"pack_voucher_label",at,"已领展签的称谓与原凭证登记不一致");
    node.claimed+=entry.grams;
    const original=this.original.get(entry.source,entry.booth,entry.lot);
    need(original,"pack_node",at,"找不到份额对应的原始来件凭证");
    claims.push({id:entry.id,at:entry.at,node:key,source:entry.source,booth:entry.booth,lot:entry.lot,
      grams:entry.grams,locale:entry.locale,name:entry.name,voucher:entry.voucher,proof,
      originalProof:original.proof});
  }

  private makePackageNode(spec:PackageSpec,start:PackOpen,proof:Provenance,draft:Map<string,NodeState>,
    originId:string|null,product:string|null,designation:Designation,labels:PackLabel[]|null,at:number):NodeState {
    const key=keyOf(start.source,spec.booth,spec.id);
    need(!draft.has(key),"pack_lot_used",at,"新包装编号与已有母样或包装冲突："+key);
    this.scope.booth(spec.booth,at);
    const node:NodeState={key,source:start.source,booth:spec.booth,lot:spec.id,kind:"package",
      registered:spec.grams,claimed:0,movedOut:0,
      origin:designation==="verified"?originId:null,
      product:designation==="verified"?product:null,
      designation,labels,bornAt:start.at,batch:start.id,proof,withdrawnAt:null};
    draft.set(key,node);
    return node;
  }

  private checkSpecLabels(spec:PackageSpec,originId:string,at:number){
    if(!spec.labels) return;
    const canonical=this.scope.origin(originId,at);
    for(const label of spec.labels){
      need(canonical.names.get(label.locale)===label.name,"pack_label",at,
        "包装展签词与登记的可用称谓不符");
    }
  }

  private applySplit(entry:PackSplit,proof:Provenance,start:PackOpen,
    draft:Map<string,NodeState>,edges:AllocationEdge[],packages:PackageRow[],at:number){
    const parent=this.resolve(entry.parent,draft,at);
    need(parent.designation!=="mismatch","designation_mismatch",at,
      "称谓核对不一致的来源不能继续分装领签");
    const total=entry.packages.reduce((sum,pkg)=>sum+pkg.grams,0);
    need(total<=availableOf(parent),"pack_balance",at,
      "分装重量超过母样尚未移动的余额");
    const canonicalOrigin=parent.origin?this.scope.origin(parent.origin,at):null;
    for(const spec of entry.packages){
      this.scope.booth(spec.booth,at);
      const designation:Designation=parent.designation==="verified"?"verified":"checking";
      let labels:PackLabel[]|null=null;
      if(designation==="verified"&&canonicalOrigin){
        this.checkSpecLabels(spec,canonicalOrigin.id,at);
        labels=spec.labels?sortLabels(spec.labels):
          [...canonicalOrigin.names].sort(([a],[b])=>order(a,b)).map(([locale,name])=>({locale,name}));
      }else if(spec.labels){
        // 来源称谓尚在核查时，分装包装也不能自带称谓继承。
        need(false,"designation_pending",at,"来源称谓核查未完成，分装包装不能确定展签称谓");
      }
      const node=this.makePackageNode(spec,start,proof,draft,parent.origin,parent.product,
        designation,labels,at);
      parent.movedOut+=spec.grams;
      edges.push({from:parent.key,to:node.key,grams:spec.grams,operation:entry.id,
        operationType:"split",at:entry.at,proof});
      packages.push({...node,components:[{...entry.parent,grams:spec.grams,kind:parent.kind,
        origin:parent.origin,proof:parent.proof}],
        operation:{id:entry.id,type:"split",at:entry.at,batch:start.id,proof}});
    }
  }

  private applyMerge(entry:PackMerge,proof:Provenance,start:PackOpen,
    draft:Map<string,NodeState>,edges:AllocationEdge[],packages:PackageRow[],at:number){
    const spec=entry.package;
    const refs=spec.components;
    const sources=refs.map(ref=>this.resolve(ref,draft,at));
    for(const [index,ref] of refs.entries()){
      const source=sources[index];
      need(ref.grams<=availableOf(source),"pack_balance",at,
        "合并分量超过来源当前可移动余额："+nodeKey(ref));
    }
    // 称谓核对：显式 pending，或任一来源尚无确定称谓，或各来源产区不一致，
    // 都不能让合并样继承任一原料称谓。
    let designation:Designation="verified";
    let originId:string|null=null;
    if(spec.check==="pending"||sources.some(node=>node.designation!=="verified"||!node.origin)){
      designation="checking";
    }else{
      const origins=new Set(sources.map(node=>node.origin));
      if(origins.size!==1){ designation="mismatch"; }
      else { originId=[...origins][0]!; }
    }
    let labels:PackLabel[]|null=null;
    let product:string|null=null;
    if(designation==="verified"&&originId){
      this.checkSpecLabels(spec,originId,at);
      const canonical=this.scope.origin(originId,at);
      product=canonical.product;
      labels=spec.labels?sortLabels(spec.labels):
        [...canonical.names].sort(([a],[b])=>order(a,b)).map(([locale,name])=>({locale,name}));
    }else if(spec.labels){
      need(false,"designation_pending",at,"称谓未核对一致的合并样不能登记或继承展签称谓");
    }
    const node=this.makePackageNode(spec,start,proof,draft,originId,product,designation,labels,at);
    const traces:ComponentTrace[]=[];
    refs.forEach((ref,index)=>{
      const source=sources[index]!;
      source.movedOut+=ref.grams;
      edges.push({from:source.key,to:node.key,grams:ref.grams,operation:entry.id,
        operationType:"merge",at:entry.at,proof});
      traces.push({...ref,kind:source.kind,origin:source.origin,proof:source.proof});
    });
    packages.push({...node,components:traces,
      operation:{id:entry.id,type:"merge",at:entry.at,batch:start.id,proof}});
  }
}

export interface PackIntake {
  desk:PackLedger;
  failure:{code:string;at:number;message:string}|null;
  read:number;
  length:number;
  digest:string;
}

export async function intakePack(path:string,scope:Scope,chunk:number,salvage:boolean,
  original:Ledger):Promise<PackIntake> {
  const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try{
    const before=await file.stat();
    const limit=48*1024*1024;
    need(before.isFile()&&before.size<=limit,"file",0,"分装说明须为容量受限的普通文件");
    const buffer=Buffer.alloc(count(chunk,"chunk",1,1024*1024));
    const reader=new Reader();
    const desk=new PackLedger(scope,original);
    const assembly=new PackAssembly(packet=>desk.accept(packet));
    const fingerprint=createHash("sha256");
    let position=0;
    let failure:PackIntake["failure"]=null;
    function fail(reason:unknown){
      if(!salvage||!(reason instanceof IntakeError)) throw reason;
      failure={code:reason.code,at:reason.at,message:reason.message};
    }
    for(;;){
      const {bytesRead}=await file.read(buffer,0,buffer.length,position);
      if(!bytesRead) break;
      position+=bytesRead;
      need(position<=limit,"file",position,"分装说明超过总字节限制");
      const bytes=buffer.subarray(0,bytesRead);
      fingerprint.update(bytes);
      if(!failure){
        try{ reader.push(bytes,next=>assembly.push(next)); }catch(error){ fail(error); }
      }
    }
    const after=await file.stat();
    need(before.size===after.size&&before.mtimeMs===after.mtimeMs&&position===after.size,
      "changed",position,"读取分装说明过程中发现源文件变化");
    if(!failure){
      try{ reader.finish(); assembly.finish(reader.at); }catch(error){ fail(error); }
    }
    return {desk,failure,read:reader.at,length:position,digest:fingerprint.digest("hex")};
  }finally{
    await file.close();
  }
}

export function writePack(rows:unknown):{bytes:Buffer;batches:number}{
  need(Array.isArray(rows)&&rows.length>0&&rows.length<=18000,"pack_writer",0,"请选择有限数量的分装声明");
  const assembly=new PackAssembly(()=>{});
  const reader=new Reader();
  const blocks:Buffer[]=[];
  let total=0;
  for(const item of rows){
    const data=Buffer.from("\x1e"+JSON.stringify(item)+"\n");
    total+=data.length;
    need(total<=16*1024*1024,"pack_writer",total,"生成分装材料超过容量");
    reader.push(data,record=>assembly.push(record));
    blocks.push(data);
  }
  reader.finish();
  assembly.finish(reader.at);
  return {bytes:Buffer.concat(blocks,total),batches:assembly.count};
}

export interface PackCardRow {
  kind:NodeKind;
  key:string;
  source:string;
  booth:string;
  lot:string;
  title:string|null;
  origin:string|null;
  product:string|null;
  grams:number;
  designation:Designation;
  status:"approved"|"not_yet"|"withdrawn"|"expired"|"language_missing"|
    "designation_pending"|"designation_mismatch"|"fully_moved";
  proof:Provenance;
  components?:ComponentTrace[];
}

export interface PackReview {
  find:Request;
  booths:{id:string;title:string;hall:string;displayed:number;maximum:number}[];
  passing:PackCardRow[];
  hold:PackCardRow[];
}

export function packReview(scope:Scope,desk:PackLedger,find:Request):PackReview {
  const boothSet=new Set(find.booths);
  const rows:PackCardRow[]=desk.nodes().filter(node=>boothSet.has(node.booth)).map(node=>{
    const base:PackCardRow={kind:node.kind,key:node.key,source:node.source,booth:node.booth,
      lot:node.lot,title:null,origin:node.origin,product:node.product,grams:availableOf(node),
      designation:node.designation,status:"approved",proof:node.proof};
    if(node.bornAt>find.date) return {...base,status:"not_yet"};
    if(node.withdrawnAt&&node.withdrawnAt<=find.date) return {...base,status:"withdrawn"};
    if(node.designation==="checking") return {...base,status:"designation_pending"};
    if(node.designation==="mismatch") return {...base,status:"designation_mismatch"};
    const permission=scope.issued(node.source,node.booth,node.origin??"",find.date);
    if(!permission) return {...base,status:"expired"};
    const title=node.labels?.find(label=>label.locale===find.locale)?.name??null;
    if(!title) return {...base,status:"language_missing"};
    if(availableOf(node)<=0) return {...base,status:"fully_moved"};
    const pkg=desk.packages().find(row=>row.key===node.key);
    return {...base,title,status:"approved",...(pkg?{components:pkg.components}:{})};
  });
  rows.sort((a,b)=>order(a.booth,b.booth)||order(a.source,b.source)||order(a.lot,b.lot));
  const passing=rows.filter(row=>row.status==="approved");
  const group=new Map<string,number>();
  for(const row of passing) group.set(row.booth,(group.get(row.booth)??0)+row.grams);
  const booths=find.booths.sort(order).map(id=>{
    const info=scope.booth(id);
    return {id,title:info.title,hall:info.hall,displayed:group.get(id)??0,maximum:info.maximum};
  });
  return {find,booths,passing,hold:rows.filter(row=>row.status!=="approved")};
}

export interface PackCardCertificate {
  schema:2;
  kind:"pack-labels";
  find:Request;
  input:{digest:string;len:number};
  pack:{digest:string;len:number};
  settlement:string;
  scope:string;
  cards:PackCardRow[];
  held:number;
  seal:string;
}

export function sealPackCards(original:Intake,pack:PackIntake,find:Request):PackCardCertificate {
  need(!original.failure&&!pack.failure,"unsealed",0,"只有完整的原始来件与分装说明才能生成展签回执");
  const scope=original.ledger.scope;
  const check=packReview(scope,pack.desk,find);
  const cards=check.passing.map(row=>({...row}));
  const proof:Omit<PackCardCertificate,"seal">={
    schema:2,kind:"pack-labels",find,
    input:{digest:original.digest,len:original.length},
    pack:{digest:pack.digest,len:pack.length},
    settlement:pack.desk.digest(),
    scope:scope.digest,
    cards,held:check.hold.length,
  };
  const seal=createHash("sha256").update(JSON.stringify(proof)).digest("hex");
  return {...proof,seal};
}

export function verifyPackCards(original:Intake,pack:PackIntake,value:unknown){
  const data=object(value,["schema","kind","find","input","pack","settlement","scope","cards","held","seal"]);
  need(data.schema===2&&data.kind==="pack-labels","card_version",0,"分装展签回执格式不符");
  const from=object(data.input,["digest","len"]);
  const packed=object(data.pack,["digest","len"]);
  need(count(from.len,"length",0,48*1024*1024)===original.length&&checksum(from.digest)===original.digest,
    "card_input",0,"分装展签来自另一份原始来件");
  need(count(packed.len,"length",0,48*1024*1024)===pack.length&&checksum(packed.digest)===pack.digest,
    "card_pack",0,"分装展签来自另一份分装说明");
  need(checksum(data.settlement)===pack.desk.digest(),"card_settlement",0,"分装余额复算不一致");
  need(checksum(data.scope)===original.ledger.scope.digest,"card_scope",0,"许可登记已变化");
  const generated=sealPackCards(original,pack,request(data.find));
  need(JSON.stringify(generated)===JSON.stringify(data),"card_proof",0,"分装展签内容与复算不一致");
  return {valid:true,seal:generated.seal,items:generated.cards.length,held:generated.held};
}

export interface WidthResult {
  width:number;
  fingerprint:string;
  failure:PackIntake["failure"];
}

export async function comparePacking(path:string,scope:Scope,widths:number[],original:Ledger):
Promise<{same:boolean;results:WidthResult[]}>{
  const results:WidthResult[]=[];
  for(const width of widths){
    const result=await intakePack(path,scope,width,false,original);
    results.push({width,fingerprint:result.desk.balanceDigest(),failure:result.failure});
  }
  return {same:results.every(row=>row.fingerprint===results[0]!.fingerprint),results};
}

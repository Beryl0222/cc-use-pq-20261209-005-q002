import assert from "node:assert/strict";
import test from "node:test";
import { Scope } from "../src/scope.js";
import { Ledger } from "../src/ledger.js";
import { Reader, IntakeError } from "../src/wire.js";
import { PackAssembly, PackLedger, intakePack, packReview, sealPackCards, verifyPackCards, availableOf } from "../src/packing.js";
import { request, review as legacyReview } from "../src/cards.js";
import { intake } from "../src/input.js";
import { read, wire, ledger as baseLedger, sample, temporary, put, start, end, tea } from "./support.js";

function packLedger(scope:Scope,original:Ledger,data:Buffer,width=1):PackLedger {
  const desk=new PackLedger(scope,original);
  const assembly=new PackAssembly(packet=>desk.accept(packet));
  const reader=new Reader();
  for(let i=0;i<data.length;i+=width) reader.push(data.subarray(i,i+width),record=>assembly.push(record));
  reader.finish();
  assembly.finish(reader.at);
  return desk;
}

const openPack=(overrides:object={})=>({type:"pack-open",id:"P1",desk:"LabelDesk",source:"Board",
  at:"2026-12-09",version:1,...overrides});
const sealPack=(id="P1",expected=2)=>({type:"pack-seal",id,expected});
const findZh=request({name:"PackShow",date:"2026-12-09",locale:"zh",booths:["Main"]});

test("分装守恒：已领份额冻结原凭证，余额随包装移动，每个包装可回溯原来件",async()=>{
  const {scope}=await sample();
  const source=wire([start("CanFirst"),tea({lot:"T1",grams:3000}),end("CanFirst")]);
  const original=baseLedger(scope,source,11);
  const rows=[
    openPack(),
    {type:"claim",id:"C1",at:"2026-12-09",source:"Board",booth:"Main",lot:"T1",
      grams:1000,locale:"zh",name:"山岚茶"},
    {type:"split",id:"S1",at:"2026-12-09",parent:{source:"Board",booth:"Main",lot:"T1"},packages:[
      {id:"PA",booth:"Main",grams:900,labels:[{locale:"zh",name:"山岚茶"}]},
      {id:"PB",booth:"Main",grams:1100},
    ]},
    sealPack("P1",2),
  ];
  const bytes=wire(rows);
  const digests=new Set< string>();
  let desk!:PackLedger;
  for(const width of [1,2,7,83,4096]){
    const current=packLedger(scope,original,bytes,width);
    digests.add(current.balanceDigest());
    if(width===1) desk=current;
  }
  assert.equal(digests.size,1,"不同分块读取必须得到相同余额指纹");

  const t1=desk.get("Board/Main/T1")!;
  assert.deepEqual([t1.registered,t1.claimed,t1.movedOut,t1.registered-t1.claimed-t1.movedOut],
    [3000,1000,2000,0]);
  const pa=desk.get("Board/Main/PA")!;
  const pb=desk.get("Board/Main/PB")!;
  assert.equal(pa.registered-pa.movedOut,900);
  assert.equal(pb.labels?.find(l=>l.locale==="zh")?.name,"山岚茶");

  const [paRow]=desk.packages().filter(row=>row.lot==="PA");
  assert.deepEqual(paRow.components.map(c=>({lot:c.lot,grams:c.grams,kind:c.kind,origin:c.origin})),
    [{lot:"T1",grams:900,kind:"original",origin:"Hill"}]);
  const sourceItem=original.get("Board","Main","T1")!;
  assert.equal(paRow.components[0]!.proof.hash,sourceItem.proof.hash);
  const claim=desk.claims()[0]!;
  assert.equal(claim.originalProof.hash,sourceItem.proof.hash,"已领份额必须挂接原始来件凭证");
  assert.equal(claim.name,"山岚茶");

  // 质量守恒：原样品净重 = 已领份额 + 各新包装净重
  const packageGrams=desk.packages().reduce((sum,row)=>sum+row.registered,0);
  assert.equal(t1.registered,desk.claims().reduce((sum,row)=>sum+row.grams,0)+packageGrams);

  const review=packReview(scope,desk,findZh);
  assert.deepEqual(review.passing.map(row=>[row.lot,row.title,row.grams]),
    [["PA","山岚茶",900],["PB","山岚茶",1100]]);
  assert.deepEqual(review.hold.map(row=>[row.lot,row.status]),[["T1","fully_moved"]]);
  assert.equal(review.booths[0]!.displayed,2000,"母样与子包装不得重复计重");
});

test("合并仅在核对为同一可用称谓时可领签；核查中不继承任一原料称谓",async()=>{
  const {scope}=await sample();
  const sourceRows=[
    start("Arrival","Board","2026-12-09",2),
    tea({lot:"T1",grams:3000}),
    tea({lot:"T2",grams:1200}),
    tea({lot:"G1",origin:"Brook",product:"Grain",grams:2500,
      labels:[{locale:"zh",name:"清溪谷物"}]}),
    end("Arrival",3),
  ];
  const original=baseLedger(scope,wire(sourceRows),5);
  const packRows=[
    openPack({version:2}),
    {type:"merge",id:"MG-OK",at:"2026-12-09",package:{id:"MGOK",booth:"Main",grams:2000,
      components:[{source:"Board",booth:"Main",lot:"T1",grams:800},
        {source:"Board",booth:"Main",lot:"T2",grams:1200}]}},
    {type:"merge",id:"MG-PENDING",at:"2026-12-09",package:{id:"MGP",booth:"Main",grams:1000,
      check:"pending",
      components:[{source:"Board",booth:"Main",lot:"T1",grams:200},
        {source:"Board",booth:"Main",lot:"G1",grams:800}]}},
    {type:"merge",id:"MG-MISMATCH",at:"2026-12-09",package:{id:"MGM",booth:"Main",grams:2000,
      components:[{source:"Board",booth:"Main",lot:"T1",grams:1000},
        {source:"Board",booth:"Main",lot:"G1",grams:1000}]}},
    sealPack("P1",3),
  ];
  const desk=packLedger(scope,original,wire(packRows),3);

  const ok=desk.get("Board/Main/MGOK")!;
  assert.equal(ok.designation,"verified");
  assert.equal(ok.origin,"Hill");
  assert.equal(ok.labels?.find(l=>l.locale==="zh")?.name,"山岚茶");
  const pending=desk.get("Board/Main/MGP")!;
  assert.equal(pending.designation,"checking");
  assert.equal(pending.origin,null);
  assert.equal(pending.labels,null,"核查中的合并样不得继承原料称谓");
  const mismatch=desk.get("Board/Main/MGM")!;
  assert.equal(mismatch.designation,"mismatch");
  assert.equal(mismatch.labels,null);

  const review=packReview(scope,desk,findZh);
  assert.deepEqual(review.passing.map(row=>[row.lot,row.title,row.grams]),[
    ["G1","清溪谷物",700],["MGOK","山岚茶",2000],["T1","山岚茶",1000]]);
  const hold=new Map(review.hold.map(row=>[row.lot,row]));
  assert.equal(hold.get("MGP")?.status,"designation_pending");
  assert.equal(hold.get("MGP")?.title,null);
  assert.equal(hold.get("MGM")?.status,"designation_mismatch");
  assert.equal(hold.get("MGM")?.title,null);

    // 旧展签视图仍按原始来件完整重量查询，不受分装办结影响。
  const legacy=legacyReview(original,findZh);
  assert.equal(legacy.passing.length,3);
  assert.deepEqual(legacy.passing.map(row=>row.lot).sort(),["G1","T1","T2"]);

  // 分装展签回执可复算、可验证，篡改即拒。
  await temporary(async dir=>{
    const sourcePath=await put(dir,"source.seq",wire(sourceRows));
    const packPath=await put(dir,"pack.seq",wire(packRows));
    const sourceReport=await intake(sourcePath,scope,1,false);
    const packReport=await intakePack(packPath,scope,1,false,sourceReport.ledger);
    const cert=sealPackCards(sourceReport,packReport,findZh);
    assert.deepEqual(cert.cards.map(card=>card.lot),["G1","MGOK","T1"]);
    assert.equal(cert.held,3);
    assert.equal(verifyPackCards(sourceReport,packReport,cert).valid,true);
    assert.throws(()=>verifyPackCards(sourceReport,packReport,{...cert,held:9}),/复算不一致/);
    assert.throws(()=>verifyPackCards(sourceReport,packReport,{...cert,seal:"0".repeat(64)}),/复算不一致/);
  });
});

test("整项确认前不扣余额；坏尾与任意切点都不会产生部分办结",async()=>{
  const {scope}=await sample();
  const source=wire([start(),tea(),end()]);
  const original=baseLedger(scope,source,1);
  const complete=wire([
    openPack(),
    {type:"split",id:"S1",at:"2026-12-09",parent:{source:"Board",booth:"Main",lot:"T1"},packages:[
      {id:"PA",booth:"Main",grams:3000}]},
    sealPack("P1",1),
  ]);
  await temporary(async dir=>{
    const sourcePath=await put(dir,"source.seq",source);
    const packPath=await put(dir,"pack.seq",complete);
    const sourceReport=await intake(sourcePath,scope,1,false);

    // 切在 split 记录中段：整批未封口，salvage 只诊断、不提交。
    const cut=complete.indexOf(Buffer.from('"packages"'))+12;
    const cutPath=await put(dir,"cut.seq",complete.subarray(0,cut));
    const salvaged=await intakePack(cutPath,scope,1,true,sourceReport.ledger);
    assert.ok(salvaged.failure);
    assert.equal(salvaged.desk.packages().length,0);
    assert.equal(salvaged.desk.claims().length,0);
    assert.equal(availableOf(salvaged.desk.get("Board/Main/T1")!),3000);
    await assert.rejects(intakePack(cutPath,scope,1,false,sourceReport.ledger),/残缺|声明|JSON|括号/);

    // 完整文件在任意读取宽度下余额一致。
    for(const width of [1,3,13,83,4096]){
      const report=await intakePack(packPath,scope,width,false,sourceReport.ledger);
      assert.equal(report.desk.balanceDigest(),
        packLedger(scope,original,complete,width).balanceDigest());
      assert.equal(report.desk.get("Board/Main/T1")!.registered,3000);
      assert.equal(report.desk.get("Board/Main/T1")!.movedOut,3000);
      assert.equal(availableOf(report.desk.get("Board/Main/PA")!),3000);
    }
  });

  // 未封口的批次直接走装配器必须报错，且没有任何包装。
  const unsealed=wire([openPack(),
    {type:"claim",id:"C1",at:"2026-12-09",source:"Board",booth:"Main",lot:"T1",
      grams:100,locale:"zh",name:"山岚茶"}]);
  const desk=new PackLedger(scope,original);
  const assembly=new PackAssembly(packet=>desk.accept(packet));
  const reader=new Reader();
  assert.throws(()=>{
    reader.push(unsealed,record=>assembly.push(record));
    reader.finish();
    assembly.finish(reader.at);
  },(error:unknown)=>error instanceof IntakeError&&error.code==="pack_truncated");
  assert.equal(desk.claims().length,0);
  assert.equal(desk.get("Board/Main/T1")!.claimed,0);
});

test("同一分装说明重传幂等：重复批次记 duplicate，余额与出处不变",async()=>{
  const {scope}=await sample();
  const sourceRows=[start(),tea(),end()];
  const original=baseLedger(scope,wire(sourceRows),13);
  const packRows=[
    openPack(),
    {type:"claim",id:"C1",at:"2026-12-09",source:"Board",booth:"Main",lot:"T1",
      grams:500,locale:"zh",name:"山岚茶"},
    {type:"split",id:"S1",at:"2026-12-09",parent:{source:"Board",booth:"Main",lot:"T1"},packages:[
      {id:"PA",booth:"Main",grams:1200},{id:"PB",booth:"Main",grams:1300}]},
    sealPack("P1",2),
  ];
  const once=packLedger(scope,original,wire(packRows),17);
  const twice=packLedger(scope,original,Buffer.concat([wire(packRows),wire(packRows)]),17);
  assert.equal(twice.balanceDigest(),once.balanceDigest());
  assert.equal(twice.packages().length,2);
  assert.deepEqual(twice.records().map(row=>[row.id,row.status]),[["P1","accepted"],["P1","duplicate"]]);
  const [accepted,repeated]=twice.records();
  assert.equal(accepted!.semantic,repeated!.semantic);
  assert.notEqual(accepted!.documents[1]!.range.from,repeated!.documents[1]!.range.from);
  assert.equal(availableOf(twice.get("Board/Main/T1")!),0);
  // 内容变化的重传必须冲突，不能静默覆盖。
  const changed=structuredClone(packRows);
  (changed[2] as {packages:{grams:number}[]}).packages[0]!.grams=1201;
  assert.throws(()=>packLedger(scope,original,Buffer.concat([wire(packRows),wire(changed)]),17),
    /内容发生变化/);
});

test("分装业务规则失败时整批回滚并给出稳定错误码",async()=>{
  const {scope}=await sample();
  const sourceRows=[
    start("A","Board","2026-12-07",1),
    tea({lot:"T1",grams:3000}),
    tea({lot:"T2",grams:1200}),
    end("A",2),
  ];
  const original=baseLedger(scope,wire(sourceRows),1);

  const attempt=(rows:unknown[],code:string)=>{
    const desk=new PackLedger(scope,original);
    const assembly=new PackAssembly(packet=>desk.accept(packet));
    const reader=new Reader();
    const data=wire(rows as Parameters<typeof wire>[0]);
    assert.throws(()=>{
      for(let i=0;i<data.length;i+=1) reader.push(data.subarray(i,i+1),record=>assembly.push(record));
      reader.finish();
      assembly.finish(reader.at);
    },(error:unknown)=>error instanceof IntakeError&&error.code===code);
    assert.equal(desk.packages().length,0);
    assert.equal(desk.claims().length,0);
    assert.equal(desk.records().filter(r=>r.status==="accepted").length,0);
    assert.equal(desk.get("Board/Main/T1")!.movedOut,0);
    assert.equal(desk.get("Board/Main/T1")!.claimed,0);
  };

  // 已领份额超过净重
  attempt([openPack(),
    {type:"claim",id:"C1",at:"2026-12-09",source:"Board",booth:"Main",lot:"T1",
      grams:3001,locale:"zh",name:"山岚茶"},sealPack("P1",1)],"pack_claim_capacity");

  // 合并分量之和与包装净重不符（解析期即拒）
  attempt([openPack(),
    {type:"merge",id:"M1",at:"2026-12-09",package:{id:"MGX",booth:"Main",grams:1000,
      components:[{source:"Board",booth:"Main",lot:"T1",grams:400},
        {source:"Board",booth:"Main",lot:"T2",grams:500}]}},
    sealPack("P1",1)],"pack_weight");

  // 引用不存在的原来件
  attempt([openPack(),
    {type:"split",id:"S1",at:"2026-12-09",parent:{source:"Board",booth:"Main",lot:"NOPE"},packages:[
      {id:"PX",booth:"Main",grams:100}]},sealPack("P1",1)],"pack_node");

  // 分量超过来源余额
  attempt([openPack(),
    {type:"merge",id:"M1",at:"2026-12-09",package:{id:"MGX",booth:"Main",grams:4100,
      components:[{source:"Board",booth:"Main",lot:"T1",grams:3100},
        {source:"Board",booth:"Main",lot:"T2",grams:1000}]}},
    sealPack("P1",1)],"pack_balance");

  // 新包装编号撞已有批号
  attempt([openPack(),
    {type:"split",id:"S1",at:"2026-12-09",parent:{source:"Board",booth:"Main",lot:"T1"},packages:[
      {id:"T1",booth:"Main",grams:100}]},sealPack("P1",1)],"pack_lot_used");

  // 封口计数不一致
  assert.throws(()=>packLedger(scope,original,wire([
    openPack(),
    {type:"split",id:"S1",at:"2026-12-09",parent:{source:"Board",booth:"Main",lot:"T1"},packages:[
      {id:"PX",booth:"Main",grams:100}]},
    sealPack("P1",2)]),1),/封口计数/);

  // 未知声明种类
  assert.throws(()=>packLedger(scope,original,wire([openPack(),{type:"teleport"},sealPack("P1",1)]),1),
    /未知的分装声明种类/);
});

test("样例场景文件端到端：叙事数据得到唯一可领合并样且旧三签仍可复算",async()=>{
  const scope=new Scope(await read("scope"));
  const sourceRows=await read("pack-source");
  const packRows=await read("pack-entries");
  const find=request(await read("pack-request"));
  const original=baseLedger(scope,wire(sourceRows),83);
  const desk=packLedger(scope,original,wire(packRows,true),83);
  const review=packReview(scope,desk,find);
  assert.deepEqual(review.passing.map(row=>[row.lot,row.title,row.grams]),[["MH-01","山岚茶",2100]]);
  assert.equal(review.hold.find(row=>row.lot==="MH-02")?.status,"designation_pending");
  assert.equal(desk.balanceDigest(),
    packLedger(scope,original,wire(packRows),1).balanceDigest());
  const legacy=legacyReview(original,find);
  assert.equal(legacy.passing.length,3);
});

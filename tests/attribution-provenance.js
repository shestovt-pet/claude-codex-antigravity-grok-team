'use strict';
const assert = require('node:assert/strict');
const p = require('../common/provenance');
const legacy = { id: 'job-1', from: 'codex', role: 'проверка', modelId: 'claude-opus-5-5-high', task: 'Ты Claude, судья' };
assert.equal(p.forJob(legacy, 'antigravity').evidence_level, 'requested_only');
assert.equal(p.forJob(legacy, 'antigravity').authenticated_client, 'codex');
assert.equal(p.forJob(legacy, 'antigravity').orchestration_role, 'проверка');
assert.equal(p.forJob(legacy, 'antigravity').artifact_generator_service, 'unknown');
const changed = {...legacy};
p.observe(changed, 'antigravity', {source: 'structured_provider_model_field', reportedModel: 'gemini-3.1-pro'});
assert.equal(p.reviewerInfo(changed, 'antigravity').mismatch, true);
assert.equal(p.reviewerInfo(changed, 'antigravity').family, 'google');
const raw = JSON.stringify({event:'step_update',step_update:{step_type:'tool',tool_info:{name:'invoke_subagent',arguments:{secret:'TOP_SECRET'},output:'PRIVATE'}}});
const obs = p.agyObservation(raw,{response:'I am Claude. generate_image TOP_SECRET',model:'gemini-3.1-pro',tool_calls:[{name:'generate_image',arguments:'TOP_SECRET'},{name:'secret-tool-TOP_SECRET'}]});
assert.deepEqual(obs.toolNames,['generate_image','invoke_subagent']);
p.observe(legacy,'antigravity',obs);
assert(!JSON.stringify(legacy.provenance).includes('TOP_SECRET'));
assert.equal(legacy.provenance.provider_reported_text_model,'unknown');
assert.deepEqual(p.forJob(JSON.parse(JSON.stringify(legacy)), 'antigravity'), legacy.provenance);
assert.equal(p.agyObservation('{bad json',null).toolNames.length,0);
assert.deepEqual(p.agyObservation('',{tool_calls:[{name:'generate_image'}]}).toolNames,['generate_image']);
assert.equal(p.reviewerInfo({model:'claude-opus-5'},'antigravity').family,'anthropic');
for (const who of ['codex','grok']) {
 const j={id:'j'}; j.provenance=p.forJob(j,who); j.provenance=p.forJob(j,who);
 assert.equal(j.provenance.evidence_level,'unknown');
 assert.equal(p.reviewerInfo(j,who).family_evidence,'configured_route');
}
const codex = p.codexObservation({type:'item.completed',item:{type:'command_execution',command:'SECRET',aggregated_output:'SECRET'}});
assert.deepEqual(codex,{toolNames:['command_execution']});
assert.equal(p.codexObservation({type:'item.completed',item:{type:'agent_message',text:'generate_image'}}).toolNames.length,0);
assert.equal(p.reviewerInfo({modelId:'claude-sonnet'},'antigravity').family,p.reviewerInfo({modelId:'claude-opus'},'antigravity').family);

// Метаданные конкретного ответа. modelUsage и вложенные вызовы могут называть другие модели.
const assistant = { type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{type:'text',text:'I am GPT'}] } };
assert.equal(p.claudeModel(assistant), 'claude-sonnet-4-6');
for (const event of [{ ...assistant, parent_tool_use_id: 'tool' }, { ...assistant, isSidechain: true },
  { ...assistant, message: {...assistant.message,content:[{type:'tool_use'}]} }, { type:'result', modelUsage: { sonnet:{} } }]) assert.equal(p.claudeModel(event), null);
assert.equal(p.claudeModel({...assistant,message:{...assistant.message,content:[]}},'previous'),'previous');
assert.equal(p.claudeModel({...assistant,message:{...assistant.message,model:undefined}},'previous'),null);
const answer = {id:'123456789',model:'sonnet'};
p.report(answer,'claude',p.claudeModel(assistant),'assistant.message.model');
assert.equal(answer.modelConfirmed,false);
assert.equal(answer.provenance.evidence_level,'provider_reported');
assert.match(p.format(answer,'claude'),/запрошено sonnet, ответила claude-sonnet-4-6/);
const summary = require('../common/summary');
assert.deepEqual(summary.modelDifferences('claude',[answer,{...answer,archived:true}]),['claude 12345678 · '+p.difference(answer)]);
assert.deepEqual(p.recoveredModel(answer), { reportedModel:answer.reportedModel,modelConfirmed:false,modelEvidence:answer.modelEvidence });
const route = {model:'deepseek-flash',launchModel:'deepseek-flash',routeModel:'deepseek-flash',routeModelConfirmed:true,modelConfirmed:false,modelEvidence:'provider_route:deepseek-account (requested model)'};
const {reviewRoute} = require('../common/dsh-profiles');
assert(reviewRoute(route));
for (const patch of [{modelEvidence:'echo'}, {routeModelConfirmed:false}, {routeModel:'gpt-6'}, {launchModel:'deepseek-pro'}]) assert(!reviewRoute({...route,...patch}));
assert.equal(p.forJob(route,'deepseek').evidence_level,'requested_only');
const agy = require('../common/agy-response-model');
const field = (tag, value) => Buffer.concat([Buffer.from([...(tag < 16 ? [tag*8+2] : [tag*8+2,1]),value.length]),Buffer.from(value)]);
const pack = (...args) => field(1,Buffer.concat(args));
const low = pack(field(19,'gemini-4-neon'),field(21,'Gemini 4 Neon (Low)'));
assert.equal(agy.decode(low).model,'gemini-4-neon');
assert.equal(agy.decode(pack(field(19,'base'),field(22,'full'))).model,'full');
for (const wrong of [low.subarray(0,low.length-1),pack(field(21,'gemini-4-neon-low')),pack(field(19,'a'),field(19,'b')),pack(field(19,'bad\nname')),Buffer.of(128)]) assert.equal(agy.decode(wrong),null);
if (process.getBuiltinModule?.('node:sqlite')) {
  const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(),'agy-model-'));
  const id = require('crypto').randomUUID();
  const db = new (require('node:sqlite').DatabaseSync)(require('path').join(dir,id+'.db'));
  try {
    db.exec('CREATE TABLE trajectory_meta (cascade_id TEXT); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY,data BLOB)');
    db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(id);
    const add = db.prepare('INSERT INTO gen_metadata (data) VALUES (?)');
    add.run(low);
    const mark = agy.before(id,dir);
    assert.equal(agy.after(id,mark,dir),null);
    assert.equal(agy.after(id,{start:Date.now()+10000},dir),null);
    add.run(pack(field(19,'gemini-4-hydrogen')));
    assert.equal(agy.after(id,mark,dir).model,'gemini-4-hydrogen');
    add.run(low);
    const mixed = agy.after(id,mark,dir);
    assert.equal(mixed.model,null);
    assert.deepEqual(mixed.observedModels,['gemini-4-hydrogen','gemini-4-neon']);
    assert.equal(p.recoveredModel(mixed).modelConfirmed,false);
    const uniform = agy.before(id,dir);
    add.run(low); add.run(low);
    assert.equal(agy.after(id,uniform,dir).model,'gemini-4-neon');
    add.run(Buffer.of(128));
    assert.equal(agy.after(id,uniform,dir).model,null);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)');
    const tied = agy.before(id,dir);
    const step = db.prepare('INSERT INTO steps VALUES (?,15,3,0,?)');
    step.run(135,field(20,field(1,'final')));
    step.run(136,field(20,field(1,'service')));
    add.run(Buffer.concat([low,field(2,Buffer.of(135,1))]));
    add.run(Buffer.concat([pack(field(19,'other')),field(2,Buffer.of(136,1))]));
    assert.equal(agy.after(id,tied,dir,'final').model,'gemini-4-neon');
    assert.equal(agy.after(id,tied,dir,'different').model,null);
    const next = agy.before(id,dir);
    add.run(Buffer.concat([low,field(2,Buffer.of(135,1))]));
    assert.equal(agy.after(id,next,dir,'final').model,null);
    const fs = require('fs'), stat = fs.lstatSync;
    try {
      for (const birthtimeMs of [0, undefined, NaN]) {
        fs.lstatSync = () => ({isFile:()=>true,birthtimeMs});
        assert.equal(agy.after(id,{start:1},dir,'final'),null);
      }
    } finally { fs.lstatSync = stat; }
    db.exec("UPDATE trajectory_meta SET cascade_id='other'");
    assert.equal(agy.after(id,mark,dir),null);
  } finally { db.close(); }
}
console.log('attribution-provenance: passed');

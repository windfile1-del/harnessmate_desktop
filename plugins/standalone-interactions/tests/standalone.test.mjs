import test from 'node:test';
import assert from 'node:assert/strict';
import {validate} from '../actions.mjs';
import {consumeTurn,parseReply,shortStatus,summarizeEvent} from '../protocol.mjs';

test('model inputs are validated before forwarding to a helper',()=>{
  for(const input of [{action:'click',x:4,y:-3},{action:'key',key:'Ctrl+V'},
    {action:'move',x:9,y:2,caption:'foo'},{action:'text',text:'a\nb'},{action:'snapshot',command:'run'},
    {action:'wheel',x:3,y:4,deltaY:10000},{action:'__proto__'},null])assert.throws(()=>validate(input,true));
  assert.equal(validate({action:'text',text:'昵称'},false).text,'昵称');
});
test('Windows cannot navigate, browser rejects non-web and credential URLs',()=>{
  for(const url of ['javascript:alert(0)','file:///example','https://a:b@example.org/','data:text/html,foo'])
    assert.throws(()=>validate({action:'navigate',url},true));
  assert.throws(()=>validate({action:'navigate',url:'https://example.org/'},false));
  assert.equal(validate({action:'navigate',url:'https://example.org/'},true).action,'navigate');
});
const turn=()=>({token:'unique',sessionId:'session',turnId:'turn'});
const payload=JSON.stringify({hmAction:'unique',input:{action:'snapshot'}});
const event=(type,opts={})=>({type,turnId:'turn',sessionId:'session',payload:{text:payload},...opts});
test('only final matching assistant reply in a successful turn executes exactly once',()=>{
  const s=turn();
  for(const type of ['message.assistant.delta','tool.call.completed','message.user','thinking.delta']){
    assert.equal(consumeTurn(s,event(type)),undefined);
    assert.equal(s.reply,undefined);
  }
  consumeTurn(s,event('message.assistant.completed',{sessionId:'other'}));
  consumeTurn(s,event('message.assistant.completed',{turnId:'other'}));
  assert.equal(s.reply,undefined);
  consumeTurn(s,event('message.assistant.completed'));
  assert.equal(consumeTurn(s,event('turn.completed')).input.action,'snapshot');
  assert.equal(consumeTurn(s,event('turn.completed')),undefined);
});
test('invalidated turn or mismatched token fails closed',()=>{
  for(const type of ['turn.failed','turn.cancelled','turn.completed'])assert.throws(()=>consumeTurn(turn(),event(type)));
  assert.throws(()=>consumeTurn(turn(),event('turn.started',{turnId:'other'})));
  assert.throws(()=>parseReply(payload,'previous'));
  assert.throws(()=>parseReply('quote '+payload,'unique'));
  assert.throws(()=>parseReply(JSON.stringify({hmAction:'unique',input:{action:'snapshot'},done:'stop'}),'unique'));
});
test('cursor does not forward raw tool input, secrets or addresses',()=>{
  assert.equal(shortStatus('password=abc'),'');
  assert.equal(shortStatus('https://example.test/'),'');
  assert.equal(summarizeEvent(event('tool.call.started',{payload:{toolName:'click',input:{text:'password'}}})),'调用 · click');
  assert.equal(summarizeEvent(event('thinking.delta',{payload:{summary:'查看界面',text:'secret'}})),'思考 · 查看界面');
});

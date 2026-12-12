import { describe, expect, it } from 'vitest';
import { reportHeadlessState } from '../src/plugins/v10-html-native/ToolsPages';

describe('V10 confirmed headless reading',()=>{
  it('renders only an actual ready page and bounds text',()=>{
    expect(reportHeadlessState({state:{currentUrl:'https://example.test',status:'ready',title:'A'.repeat(300),textContent:'B'.repeat(4000)}},'Fixture',true))
      .toMatchObject({success:true,title:'A'.repeat(200),excerpt:'B'.repeat(3500)});
  });
  it('does not report unsuccessful submissions or an old failure as success',()=>{
    expect(reportHeadlessState({state:{status:'idle'}},'Fixture',true)).toEqual(expect.objectContaining({success:false}));
    expect(reportHeadlessState({state:{currentUrl:'https://example.test',status:'error',title:'Old'}},'Fixture',false))
      .toEqual(expect.not.objectContaining({success:true,title:'Old'}));
    expect(reportHeadlessState(undefined,'Fixture',true)).toEqual(expect.objectContaining({success:false}));
  });
  it('a read of genuine idle state is not a page-read confirmation',()=>{
    expect(reportHeadlessState({state:{status:'idle'}},'Fixture',false)).toEqual({success:true,message:'Fixture尚未打开网页。'});
  });
});

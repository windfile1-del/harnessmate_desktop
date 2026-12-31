import json,subprocess,queue,threading,time,uuid,sys,pathlib,os
driver,fixture_state=sys.argv[1:]
state=pathlib.Path(fixture_state); command=state.with_name(state.stem+'.command')
p=subprocess.Popen([sys.executable,'-u',driver],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,bufsize=1)
out=queue.Queue();events=[]
def read():
 for line in p.stdout:
  out.put(json.loads(line))
threading.Thread(target=read,daemon=True).start()
def request(op,**args):
 i=str(uuid.uuid4());p.stdin.write(json.dumps(dict(id=i,op=op,**args))+'\n');p.stdin.flush()
 end=time.monotonic()+8
 while time.monotonic()<end:
  data=out.get(timeout=max(0.1,end-time.monotonic()))
  if data.get('event'):events.append(data);continue
  assert data.get('id')==i,data
  return data
 raise AssertionError('timeout')
def until_fault():
 end=time.monotonic()+4
 while time.monotonic()<end:
  data=out.get(timeout=max(.1,end-time.monotonic()))
  if data.get('event')=='streamState' and not data['stream']['active'] and data['stream']['error']:return data['stream']['error']
 raise AssertionError('no native fault')
try:
 w=next(w for w in request('list')['result'] if w['title']=='Skydive Safe Fixture')
 tid=w['id'];old=request('capture',targetId=tid,markModel=True)['result']
 assert request('streamStart',targetId=tid,fps=8,pushContextFrames=False,streamId=str(uuid.uuid4()))['result']['ok']
 command.write_text('resize')
 fault=until_fault();assert 'GEOMETRY_CHANGED' in fault,fault
 assert request('capture',targetId=tid,preferStream=False)['error']==fault
 assert request('execute',targetId=tid,bounds=old['bounds'],action={'kind':'click','x':145,'y':52,'button':'left'})['error']==fault
 assert request('conditionalExecute',targetId=tid,bounds=old['bounds'],expectedFrameHash=old['tiles']['frameHash'],expectedPointer=old['pointer'],action={'kind':'click','x':145,'y':52,'button':'left'})['error']==fault
 assert request('streamStop',targetId=tid)['result']['ok']
 assert request('capture',targetId=tid,preferStream=False)['error']==fault
 assert json.loads(state.read_text())['clicks']==0
 assert request('streamStart',targetId=tid,fps=8,pushContextFrames=False,streamId=str(uuid.uuid4()))['result']['ok']
 begin=request('streamStatus',targetId=tid)['result']['stream'];time.sleep(1.3)
 end=request('streamStatus',targetId=tid)['result']['stream']
 assert end['captured']-begin['captured']>=4 and not end['pushContextFrames'],end
 assert not any(e.get('event')=='streamFrame' for e in events),events
 new=request('capture',targetId=tid,preferStream=True,markModel=True)['result'];assert new['bounds']!=old['bounds']
 assert request('streamStop',targetId=tid)['result']['ok']
 err=request('execute',targetId=tid,bounds=new['bounds'],action={'kind':'click','x':145,'y':52,'button':'left'})['error']
 assert err=='DRIVER_OBSERVE_FIRST',err
 def atomic(frame):
  return request('conditionalExecute',targetId=tid,bounds=frame['bounds'],expectedFrameHash=frame['tiles']['frameHash'],expectedPointer=frame['pointer'],action={'kind':'click','x':145,'y':52,'button':'left'})['result']
 rejected=atomic(new);assert rejected['notStarted'] and rejected['error']=='DRIVER_OBSERVE_FIRST',rejected
 assert json.loads(state.read_text())['clicks']==0
 # A newly marked actual image can be conditionally verified, without serving
 # an image, then genuinely used for fresh atomic action. Exact pixel change
 # instead gives a real replan picture and no click, even on raw wire.
 fresh=request('capture',targetId=tid,markModel=True)['result']
 meta=request('capture',targetId=tid,knownFrameHash=fresh['tiles']['frameHash'],expectedPointer=fresh['pointer'],markModel=True,includeTiles=True)['result']
 assert meta['unchanged'] and 'dataUrl' not in meta and 'hashes' not in meta['tiles'] and meta['stream']['encodingSkipped']
 seq=json.loads(state.read_text())['commandSeq'];command.write_text('pixel-toggle')
 until=time.monotonic()+8
 while time.monotonic()<until:
  st=json.loads(state.read_text())
  if st['commandSeq']>seq and st['lastCommand']=='pixel-toggle':break
  time.sleep(.04)
 else:raise AssertionError('fixture change not confirmed')
 rejected=atomic(fresh);assert rejected['stale'] and rejected['notStarted'] and rejected['frame']['dataUrl']
 assert rejected['frame']['tiles']['frameHash']!=fresh['tiles']['frameHash']
 assert json.loads(state.read_text())['clicks']==0
 print('PASS raw native conditional metadata and same-request stale reject, no input; stop invalidates atomic anchor too; no push mode still samples and emits faults')
 print('PASS raw native protocol fault is sticky even without any JS fault listener; normal stop invalidates old executable observation; explicit restart recovers; fixture clicks=0')
finally:
 p.stdin.close()
 try:p.wait(3)
 except subprocess.TimeoutExpired:p.kill();p.wait()

import {expect, it, vi, afterEach} from 'vitest';
import {checksum, installer, newer, downloadRelease, inspectRelease} from '../../../apps/desktop/src/updates';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
afterEach(()=>vi.unstubAllGlobals());
it('only upgrades to a newer stable version',()=>{
  expect(newer('0.10.0','0.9.9')).toBe(true);
  expect(newer('0.3.0','0.3.1')).toBe(false);
  expect(newer('0.3.1','0.3.1')).toBe(false);
  expect(()=>newer('0.4.0-beta','0.3.1')).toThrow();
});
it('selects the right architecture and matches historical Windows names',()=>{
  expect(installer('1.2.3','darwin','arm64')).toBe('Dispatch-1.2.3-arm64.dmg');
  expect(installer('1.2.3','darwin','x64')).toBe('Dispatch-1.2.3.dmg');
  expect(installer('1.2.3','linux','x64')).toBe('Dispatch-1.2.3-linux-x86_64.AppImage');
  expect(installer('1.2.3','linux','x64',true)).toBe('Dispatch-1.2.3-linux-amd64.deb');
  const asset={name:installer('1.2.3','win32','x64'),size:10};
  const line='a'.repeat(64)+'  Dispatch Setup 1.2.3.exe';
  expect(checksum(line,asset)).toBe('a'.repeat(64));
  expect(()=>checksum(line+'\n'+line,asset)).toThrow();
  expect(()=>checksum(line,{...asset,digest:'sha256:bad'})).toThrow();
});
it('verifies before exposing a download and removes corrupt files',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'dispatch-update-'));
  try {
    const name=installer('1.0.1',process.platform,process.arch,!process.env.APPIMAGE);
    const hash=createHash('sha256').update('good').digest('hex');
    let body='evil';
    vi.stubGlobal('fetch',vi.fn(async (url:string)=>url.endsWith('/latest')
      ?Response.json({tag_name:'v1.0.1',assets:[{name,size:4},{name:'SHA256SUMS.txt'}]})
      :new Response(url.endsWith('.txt')?hash+'  '+name:body)));
    await expect(downloadRelease('1.0.0','1.0.2',dir)).rejects.toThrow();
    await expect(downloadRelease('1.0.0','1.0.1',dir)).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
    body='good';
    expect(await readFile((await downloadRelease('1.0.0','1.0.1',dir)).file,'utf8')).toBe('good');
  } finally {await rm(dir,{recursive:true,force:true});}
});

it.each([false,true])('uses inactivity instead of total download time (stalled=%s)',async stalled=>{
  const dir=await mkdtemp(join(tmpdir(),'dispatch-slow-'));
  const name=installer('1.0.1',process.platform,process.arch,!process.env.APPIMAGE);
  const hash=createHash('sha256').update('abcdef').digest('hex');
  vi.useFakeTimers();
  try {
    vi.stubGlobal('fetch',async (url:string,{signal}:{signal:AbortSignal})=>{
      if(url.endsWith('/latest')) return Response.json({tag_name:'v1.0.1',assets:[{name,size:6},{name:'SHA256SUMS.txt'}]});
      if(url.endsWith('.txt')) return new Response(hash+'  '+name);
      return {ok:true,status:200,body:(async function*(){
        for(const letter of 'abcdef') {
          vi.advanceTimersByTime(stalled && letter==='c'?91_000:60_000);
          signal.throwIfAborted();
          yield Buffer.from(letter);
        }
      })()};
    });
    const download=downloadRelease('1.0.0','1.0.1',dir);
    if(stalled) {
      await expect(download).rejects.toMatchObject({name:'AbortError'});
      expect(await readdir(dir)).toEqual([]);
    } else {
      expect(await readFile((await download).file,'utf8')).toBe('abcdef');
    }
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    await rm(dir,{recursive:true,force:true});
  }
});

it('recovers the first check after a connection reset and temporary 502', async()=>{
  vi.useFakeTimers();
  try {
    const report=vi.fn();
    const fetch=vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed',{cause:{code:'ECONNRESET',message:'not for logs'}}))
      .mockResolvedValueOnce(new Response('',{status:502}))
      .mockResolvedValueOnce(Response.json({tag_name:'v0.3.6',assets:[]}));
    vi.stubGlobal('fetch',fetch);
    const check=inspectRelease('0.3.6','darwin','x64',false,report);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await check).toMatchObject({latest:'0.3.6',available:false});
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(report).toHaveBeenCalledWith({codes:['ECONNRESET','HTTP_502'],source:'api',attempts:expect.any(Array),recovered:true});
  } finally {vi.useRealTimers();}
});

it('caps timeouts at three attempts and reports failure without claiming the app is current',async()=>{
  vi.useFakeTimers();
  try {
    const fetch=vi.fn().mockRejectedValue(new DOMException('time limit','TimeoutError'));
    vi.stubGlobal('fetch',fetch);
    const report=vi.fn();
    const result=expect(inspectRelease('0.3.5','darwin','x64',false,report)).rejects.toMatchObject({kind:'timeout'});
    await vi.advanceTimersByTimeAsync(2000);
    await result;
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(report).toHaveBeenCalledWith({codes:['TIMEOUT','TIMEOUT','TIMEOUT'],source:'api',attempts:expect.any(Array),recovered:false});
  } finally {vi.useRealTimers();}
});

it.each([
  [429,{},'limit'],[403,{'x-ratelimit-remaining':'0'},'limit'],
  [403,{},'http'],[503,{'retry-after':'10'},'service'],[404,{},'http'],
] as const)('does not retry HTTP %s when the server refuses or defers the check',async(status,headers,kind)=>{
  const fetch=vi.fn().mockResolvedValue(new Response('',{status,headers}));
  vi.stubGlobal('fetch',fetch);
  await expect(inspectRelease('0.3.5','darwin','x64')).rejects.toMatchObject({kind});
  expect(fetch.mock.calls.map(([url])=>new URL(url).hostname)).toEqual(['github.com','api.github.com']);
});

it('uses the web tag and published checksums when the optional API is rate-limited',async()=>{
  const name=installer('0.3.9','darwin','x64',false);
  const hash='b'.repeat(64);
  const report=vi.fn();
  const fetch=vi.fn(async (url:string)=>{
    if(url.includes('api.github.com')) return new Response('',{status:403,headers:{'x-ratelimit-remaining':'0'}});
    if(url.endsWith('/releases/latest')) return new Response('',{status:302,headers:{location:'https://github.com/Audrey-cn/agent-dispatch/releases/tag/v0.3.9'}});
    if(url.endsWith('SHA256SUMS.txt')) return new Response(hash+'  '+name+'\n');
    return new Response('',{status:404});
  });
  vi.stubGlobal('fetch',fetch);
  const result=await inspectRelease('0.3.8','darwin','x64',false,report);
  expect(result).toMatchObject({latest:'0.3.9',available:true,asset:{name}});
  expect(report).toHaveBeenCalledWith({codes:['HTTP_403'],source:'api',limit:'quota',retryAt:expect.any(Number),recovered:true});
});

it('does not bypass certificate errors or retry incomplete release metadata',async()=>{
  const fetch=vi.fn()
    .mockRejectedValueOnce(new TypeError('fetch failed',{cause:{code:'CERT_HAS_EXPIRED'}}))
    .mockResolvedValueOnce(Response.redirect('https://github.com/Audrey-cn/agent-dispatch/releases/tag/v0.3.6'))
    .mockResolvedValueOnce(Response.json({tag_name:'v0.3.6',assets:[]}))
    .mockResolvedValueOnce(Response.redirect('https://github.com/Audrey-cn/agent-dispatch/releases/tag/v0.3.6'))
    .mockResolvedValueOnce(Response.json({tag_name:'v0.3.6',assets:null}));
  vi.stubGlobal('fetch',fetch);
  await expect(inspectRelease('0.3.5','darwin','x64')).rejects.toMatchObject({kind:'tls'});
  await expect(inspectRelease('0.3.5','darwin','x64')).rejects.toMatchObject({code:'INCOMPLETE_RELEASE'});
  await expect(inspectRelease('0.3.5','darwin','x64')).rejects.toMatchObject({code:'INVALID_RELEASE'});
  expect(fetch).toHaveBeenCalledTimes(5);
});

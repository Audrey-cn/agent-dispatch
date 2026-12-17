import {expect,it} from 'vitest';
import {execFileSync,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {stageUpdate,swapScript,verifyImage,writableBundle} from '../../../apps/desktop/src/mac-update';
import {waitForInstaller} from '../../../apps/desktop/src/update-handoff';

it('refuses a changed image, a downgrade and an arbitrary install path',async()=>{
  const home=await mkdtemp(join(tmpdir(),'dispatch-test-'));
  try {
    const file=join(home,'installer.dmg');
    const digest=createHash('sha256').update('verified').digest('hex');
    await writeFile(file,'verified');
    await verifyImage(file,digest);
    await writeFile(file,'modified');
    await expect(verifyImage(file,digest)).rejects.toThrow('Installer changed');
    await expect(stageUpdate({file,digest,version:'1.0.0'},'1.0.1',home)).rejects.toThrow('Invalid update');
    await expect(writableBundle(join(home,'Dispatch.app/Contents/MacOS/Dispatch'),home)).rejects.toThrow();
  } finally { await rm(home,{recursive:true,force:true}); }
});

it.skipIf(process.platform==='win32')('rechecks the candidate after the gateway exits and relaunches the old app if staging was lost',async()=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),'dispatch handoff-')));
  const target=join(home,'Dispatch.app'),stage=join(home,'.dispatch-update-123456');
  const launcher=join(home,'open');
  const parent=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  try {
    await mkdir(target);
    await writeFile(join(target,'version'),'old');
    await mkdir(join(stage,'next.app'),{recursive:true});
    await writeFile(launcher,'#!/bin/bash\necho "$@" > "$HOME/recovery"\n',{mode:0o700});
    const helper=spawn('/bin/bash',['-c',swapScript,'test',target,stage,String(parent.pid),launcher],{
      env:{PATH:'/usr/bin:/bin',HOME:home},stdio:['ignore','pipe','ignore'],
    });
    try {
      const exited=once(helper,'exit');
      await waitForInstaller(helper);
      expect(await readFile(join(target,'version'),'utf8')).toBe('old');
      await rm(join(stage,'next.app'),{recursive:true});
      parent.kill();
      expect((await exited)[0]).toBe(1);
      expect(await readFile(join(home,'recovery'),'utf8')).toContain('--dispatch-install-failed');
      expect(await readFile(join(target,'version'),'utf8')).toBe('old');
    } finally {
      if (helper.exitCode===null) helper.kill();
    }
  } finally {
    if (!parent.killed) parent.kill();
    await rm(home,{recursive:true,force:true});
  }
});

it.skipIf(process.platform==='win32').each(['ready','failed','missing','stale','symlink','no-trash'])('handles a %s candidate without losing the previous app',async state=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),'dispatch test-')));
  try {
    const app=join(home,'Applications/Dispatch.app');
    const stage=join(home,'Applications/.dispatch-update-123456');
    const launcher=join(home,'open');
    if(state!=='no-trash') await mkdir(join(home,'.Trash'));
    await mkdir(app,{recursive:true});
    expect(await writableBundle(join(app,'Contents/MacOS/Dispatch'),home)).toBe(app);
    await writeFile(join(app,'version'),'old');
    await mkdir(stage);
    if(state==='symlink') {
      await symlink(app,join(stage,'next.app'));
    } else if(state!=='missing'){
      await mkdir(join(stage,'next.app'));
      await writeFile(join(stage,'next.app/version'),'new');
    }
    if(state==='stale') await writeFile(join(stage,'ready'),'old receipt');
    await writeFile(launcher,`#!/bin/bash
if test "$1" = "-n"; then
  if test "$STATE" = ready || test "$STATE" = no-trash; then touch ready; else exit 1; fi
else
  echo "$@" > "$HOME/recovery"
fi
`,{mode:0o700});
    const run=()=>execFileSync('/bin/bash',['-c',swapScript,'test',app,stage,'2147483647',launcher],{
      env:{PATH:'/usr/bin:/bin',HOME:home,STATE:state},timeout:6000,encoding:'utf8',stdio:'pipe',
    });
    if(['missing','stale','symlink'].includes(state)) {
      expect(run).toThrow();
      expect(await readFile(join(app,'version'),'utf8')).toBe('old');
      await expect(readFile(join(home,'recovery'))).rejects.toMatchObject({code:'ENOENT'});
      return;
    }
    expect(run()).toBe('READY\n');
    expect(await readFile(join(app,'version'),'utf8')).toBe(state==='failed'?'old':'new');
    if(state==='ready') {
      expect(await readFile(join(home,'.Trash/Dispatch-.dispatch-update-123456.disabled/version'),'utf8')).toBe('old');
    } else if (state==='no-trash') {
      expect(await readFile(join(stage,'previous.disabled/version'),'utf8')).toBe('old');
    } else {
      expect(await readFile(join(home,'recovery'),'utf8')).toContain('--dispatch-rollback');
      expect(await readFile(join(stage,'failed.disabled/version'),'utf8')).toBe('new');
    }
  } finally { await rm(home,{recursive:true,force:true}); }
});

import {expect,it} from 'vitest';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {stageUpdate,swapScript,verifyImage,writableBundle} from '../../../apps/desktop/src/mac-update';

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

it.skipIf(process.platform==='win32').each(['ready','failed','missing'])('handles a %s candidate without losing the previous app',async state=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),'dispatch test-')));
  try {
    const app=join(home,'Applications/Dispatch.app');
    const stage=join(home,'Applications/.dispatch-update-123456');
    const launcher=join(home,'open');
    await mkdir(join(home,'.Trash'));
    await mkdir(app,{recursive:true});
    expect(await writableBundle(join(app,'Contents/MacOS/Dispatch'),home)).toBe(app);
    await writeFile(join(app,'version'),'old');
    await mkdir(stage);
    if(state!=='missing'){
      await mkdir(join(stage,'next.app'));
      await writeFile(join(stage,'next.app/version'),'new');
    }
    await writeFile(launcher,`#!/bin/bash
if test "$1" = "-n"; then
  if test "$STATE" = ready; then touch ready; else exit 1; fi
else
  echo "$@" > "$HOME/recovery"
fi
`,{mode:0o700});
    execFileSync('/bin/bash',['-c',swapScript,'test',app,stage,'2147483647',launcher],{
      env:{PATH:'/usr/bin:/bin',HOME:home,STATE:state},timeout:6000,
    });
    expect(await readFile(join(app,'version'),'utf8')).toBe(state==='ready'?'new':'old');
    if(state==='ready') {
      expect(await readFile(join(home,'.Trash/Dispatch-.dispatch-update-123456.disabled/version'),'utf8')).toBe('old');
    } else {
      expect(await readFile(join(home,'recovery'),'utf8')).toContain('--dispatch-rollback');
    }
  } finally { await rm(home,{recursive:true,force:true}); }
});

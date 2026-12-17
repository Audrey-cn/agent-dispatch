import {execFile, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {access, copyFile, lstat, mkdir, mkdtemp, realpath, rm, rmdir, writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {installer, newer, type VerifiedDownload} from './updates.js';
import {waitForInstaller} from './update-handoff.js';

const run=promisify(execFile);
const prefix='.dispatch-update-';
const bundleId='com.audrey.dispatch';

export function bundleFor(executable:string) {
  return resolve(executable,'../../..');
}

export async function writableBundle(executable:string, home:string) {
  const bundle=bundleFor(executable);
  if (![join(home,'Applications','Dispatch.app'),'/Applications/Dispatch.app'].includes(bundle)
      || executable!==join(bundle,'Contents/MacOS/Dispatch') || await realpath(bundle)!==bundle) {
    throw Error('Install Dispatch in Applications first');
  }
  await access(dirname(bundle),constants.W_OK);
  return bundle;
}

export async function verifyImage(file:string, expected:string) {
  const hash=createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex')!==expected) throw Error('Installer changed');
}

async function validateBundle(bundle:string,version:string,arch:string) {
  const info=join(bundle,'Contents/Info.plist');
  const exe=join(bundle,'Contents/MacOS/Dispatch');
  if (!(await lstat(bundle)).isDirectory() || await realpath(exe)!==exe) throw Error('Unexpected bundle layout');
  for(const [key,value] of Object.entries({CFBundleIdentifier:bundleId,CFBundleShortVersionString:version,CFBundleExecutable:'Dispatch'})) {
    const {stdout}=await run('/usr/libexec/PlistBuddy',['-c','Print :'+key,info]);
    if(stdout.trim()!==value) throw Error('Unexpected '+key);
  }
  const {stdout}=await run('/usr/bin/file',['-b',exe]);
  if(!stdout.includes('Mach-O') || !stdout.includes(arch==='arm64'?'arm64':'x86_64')) throw Error('Architecture mismatch');
  await access(exe,constants.X_OK);
  // Electron's fs hooks open ASAR archives and keep the DMG busy until exit.
  // Check the regular file outside Electron so hdiutil can unmount it.
  await run('/bin/test',['-s',join(bundle,'Contents/Resources/app.asar')]);
  await run('/bin/test',['-s',join(bundle,'Contents/Resources/ui/index.html')]);
}

export async function stageUpdate(download:VerifiedDownload, current:string, bundle:string) {
  const {file,version,digest}=download;
  if(!newer(version,current) || basename(file)!==installer(version,'darwin',process.arch)) throw Error('Invalid update');
  const stage=await mkdtemp(join(dirname(bundle),prefix));
  const image=join(stage,'update.dmg'), mount=join(stage,'image'), next=join(stage,'next.app');
  let attached=false;
  try {
    await copyFile(file,image,constants.COPYFILE_EXCL);
    await verifyImage(image,digest);
    await mkdir(mount);
    await run('/usr/bin/hdiutil',['attach','-readonly','-nobrowse','-mountpoint',mount,image]);
    attached=true;
    try {
      const source=join(mount,'Dispatch.app');
      await validateBundle(source,version,process.arch);
      await run('/usr/bin/ditto',[source,next]);
      await validateBundle(next,version,process.arch);
    } finally {
      await run('/usr/bin/hdiutil',['detach',mount]);
      attached=false;
    }
    await rm(image);
    await rmdir(mount);
    return stage;
  } catch(error) {
    // Never recursively remove a mount point.
    if(!attached) {
      await rm(next,{recursive:true,force:true}).catch(()=>{});
      await rm(image,{force:true}).catch(()=>{});
      await rmdir(mount).catch(()=>{});
      await rmdir(stage).catch(()=>{});
    }
    throw error;
  }
}

// All paths are positional parameters. Only replace a stopped app. open -W
// distinguishes startup failure from a slow launch or a macOS security prompt.
export const swapScript=String.raw`
set -eu
target=$1
stage=$2
pid=$3
launcher=$4
name=$(basename "$stage")
cd "$stage"
can_swap() {
  test -x "$launcher" && test -w . && test -w "$(dirname "$target")" || return 1
  for dir in "$target" "$stage" next.app; do
    test -d "$dir" && test ! -L "$dir" || return 1
  done
  for unused in ready previous.disabled failed.disabled; do
    test ! -e "$unused" && test ! -L "$unused" || return 1
  done
}
can_swap || exit 2
printf 'READY\n'
exec > /dev/null
for i in {1..300}; do
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  sleep .2
done
if kill -0 "$pid" 2>/dev/null; then exit 1; fi
if ! can_swap || ! mv "$target" previous.disabled; then
  "$launcher" "$target" --args --dispatch-install-failed
  exit 1
fi
if mv next.app "$target"; then
  "$launcher" -n -W "$target" --args "--dispatch-update=$name" &
  opening=$!
  while kill -0 "$opening" 2>/dev/null; do
    if test -f ready; then break; fi
    sleep .25
  done
  if test -f ready; then
    mv -n previous.disabled "$HOME/.Trash/Dispatch-$name.disabled" 2>/dev/null || exit 0
    if test ! -e previous.disabled; then
      unlink ready
      cd ..
      rmdir "$stage"
    fi
    exit 0
  fi
  mv "$target" failed.disabled
fi
mv previous.disabled "$target"
"$launcher" "$target" --args --dispatch-rollback
`;

export async function launchSwap(bundle:string,stage:string) {
  const child=spawn('/bin/bash',['-c',swapScript,'dispatch-update',bundle,stage,String(process.pid),'/usr/bin/open'],{
    detached:true,stdio:['ignore','pipe','ignore'],cwd:stage,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME},
  });
  await waitForInstaller(child);
}

export const updateArg=process.argv.find(a=>/^--dispatch-update=\.dispatch-update-[a-zA-Z0-9]{6}$/.test(a));
export async function markReady() {
  if(!updateArg) return;
  const stage=join(dirname(bundleFor(process.execPath)),updateArg.split('=')[1]!);
  if((await lstat(stage)).isDirectory()) await writeFile(join(stage,'ready'),'ok',{flag:'wx',mode:0o600});
}

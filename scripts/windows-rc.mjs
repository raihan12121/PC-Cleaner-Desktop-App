import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';

const env = process.env;
assert(process.platform === 'win32' && env.GITHUB_ACTIONS === 'true' &&
    env.RUNNER_ENVIRONMENT === 'github-hosted', 'Requires a disposable hosted Windows runner');
const root = join(env.LOCALAPPDATA, 'pc_cleaner');
const updater = join(root, 'Update.exe');
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const baseline = process.argv[2] === 'upgrade'
    ? JSON.parse(readFileSync('baseline/package.json', 'utf8')).version
    : undefined;
const feed = resolve('out/make/squirrel.windows/x64');
const exe = v => join(root, 'app-' + v, 'PC Cleaner.exe');
const run = (file, ...args) => execFileSync(file, args, { encoding: 'utf8', timeout: 120000, windowsHide: true });
const ps = script => run('powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script);
const uninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\pc_cleaner';
const registered = () => ps("Test-Path -LiteralPath '" + uninstallKey + "'").trim() === 'True';
const shortcuts = () => ps(`
    $dirs = [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')
    $shell = New-Object -ComObject WScript.Shell
    Get-ChildItem -LiteralPath $dirs -Recurse -Filter 'PC Cleaner*.lnk' | ForEach-Object {
        $_.FullName + ' -> ' + $shell.CreateShortcut($_.FullName).TargetPath
    }
`).trim();

async function waitFor(label, probe) {
    for (let i = 0; i < 150; i++) {
        const value = await probe();
        if (value) return value;
        await delay(200);
    }
    throw Error('Timed out waiting for ' + label);
}

async function install(v, directory) {
    assert(!registered() && !existsSync(updater));
    run(join(directory, 'PC Cleaner-' + v + ' Setup.exe'), '--silent');
    assert(existsSync(exe(v)) && existsSync(updater) && registered(), 'installation ' + v);
    const links = shortcuts();
    console.log('Installed', v, 'shortcuts:', links);
    assert(links.includes('PC Cleaner.lnk'), 'Missing application shortcuts');
}

async function uninstall(v) {
    run(updater, '--uninstall', '--silent');
    await delay(3000);
    const remaining = existsSync(root) ? readdirSync(root) : [];
    const files = existsSync(root) ? readdirSync(root, { recursive: true }) : [];
    console.log('Uninstall state', { remaining, files: files.slice(0, 16), registered: registered(), shortcuts: shortcuts() });
    const log = join(env.LOCALAPPDATA, 'SquirrelTemp', 'SquirrelSetup.log');
    if (existsSync(log)) console.log(readFileSync(log, 'utf8').slice(-1500));
    assert(!registered(), 'Apps & Features entry remains');
    assert(!shortcuts(), 'PC Cleaner shortcuts remain');
    assert(!existsSync(exe(v)) && (!baseline || !existsSync(exe(baseline))), 'Installed application remains');
    // Squirrel writes .dead on uninstall. Report any retained updater separately.
    const allowed = ['.dead', 'Update.exe', 'SquirrelSetup.log', 'app-' + v, join('app-' + v, 'squirrel.exe')];
    assert(files.every(name => allowed.includes(name)), 'Unexpected uninstall residue');
    if (existsSync(updater)) assert(remaining.includes('.dead'), 'Updater still active');
    console.log('Uninstalled', v);
}

// Exercise the installed renderer and its real preload bridge on loopback.
async function launch(v, test) {
    const child = spawn(exe(v), ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const exited = once(child, 'exit');
    let log = '';
    child.stderr.on('data', chunk => { log = (log + chunk).slice(-5000); });
    let socket;
    try {
        const port = await waitFor('debug port', () => log.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1]);
        const page = await waitFor('renderer', async () =>
            (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json())
                .find(p => p.type === 'page' && p.url.startsWith('file:')));
        socket = new WebSocket(page.webSocketDebuggerUrl);
        await once(socket, 'open');
        let id = 0;
        const evaluate = async expression => {
            const requestId = ++id;
            const response = new Promise(resolve => {
                socket.onmessage = event => {
                    const message = JSON.parse(event.data);
                    if (message.id === requestId) resolve(message);
                };
            });
            socket.send(JSON.stringify({ id: requestId, method: 'Runtime.evaluate',
                params: { expression, awaitPromise: true, returnByValue: true } }));
            const { error, result } = await response;
            assert(!error && !result.exceptionDetails, JSON.stringify(error || result?.exceptionDetails));
            return result.result.value;
        };
        await waitFor('dashboard', () => evaluate("document.body?.innerText.includes('Overview')"));
        const invoke = (...args) => evaluate('window.api.invoke(...' + JSON.stringify(args) + ')');
        assert.equal(await invoke('app:getVersion'), v);
        if (v === version) {
            await evaluate("location.hash = '/settings'");
            await waitFor('Settings version', () => evaluate('document.body.innerText.includes(' +
                JSON.stringify('Version ' + v + ' (Windows x64)') + ')'));
        }
        console.log('Started', v);
        await test(invoke);
        socket.send(JSON.stringify({ id: ++id, method: 'Runtime.evaluate', params: { expression: 'window.api.close()' } }));
        assert.equal((await exited)[0], 0);
    } catch (error) {
        console.error(log.slice(-800));
        throw error;
    } finally {
        socket?.close();
        if (child.exitCode === null) child.kill();
    }
}

async function cleanup(invoke) {
    const dir = mkdtempSync(join(env.TEMP, 'rc-files-'));
    const old = join(dir, 'old.tmp');
    const recent = join(dir, 'recent.tmp');
    const locked = join(dir, 'protected.lock');
    for (const file of [old, recent, locked]) writeFileSync(file, 'fixture');
    for (const file of [old, locked]) {
        env.RC_FILE = file;
        ps('$f = Get-Item -LiteralPath $env:RC_FILE; $f.CreationTime = $f.LastWriteTime = (Get-Date).AddDays(-3)');
    }
    const scan = await invoke('disk:scan');
    const matches = file => scan.items.filter(i => i.path.toLowerCase() === file.toLowerCase());
    assert.equal(matches(old).length, 1);
    assert.equal(matches(recent).length + matches(locked).length, 0);
    const result = await invoke('disk:clean', matches(old), scan.scanId);
    assert.equal(result.itemsRemoved, 1);
    assert(!existsSync(old));
    for (const file of [recent, locked]) assert.equal(readFileSync(file, 'utf8'), 'fixture');
    console.log('Removed aged fixture and preserved recent and lock files');
}

const key = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PcCleanerRcFixture';
const missing = join(env.LOCALAPPDATA, 'RC Missing App');
const values = { DisplayName: 'RC Sample', InstallLocation: missing, UninstallString: '"' + join(missing, 'remove.exe') + '"' };
async function removeFixture(invoke) {
    assert(!existsSync(missing));
    for (const [name, data] of Object.entries(values)) run('reg.exe', 'add', key, '/v', name, '/d', data, '/f');
    const scan = await invoke('registry:scan');
    const items = scan.items.filter(i => i.path.toLowerCase() === key.toLowerCase());
    assert.equal(items.length, 1, 'orphan fixture');
    assert.equal(items[0].selected, false);
    await assert.rejects(invoke('registry:clean', items, scan.scanId), /explicitly selected/);
    assert.equal(ps("Test-Path 'Registry::" + key + "'").trim(), 'True');
    items[0].selected = true;
    assert.equal((await invoke('registry:clean', items, scan.scanId)).itemsRemoved, 1);
    assert.equal(ps("Test-Path 'Registry::" + key + "'").trim(), 'False');
    console.log('Removed synthetic orphan');
}

async function upgrade() {
    assert(baseline && baseline !== version);
    await install(baseline, resolve('baseline/out/make/squirrel.windows/x64'));
    const cron = '17 3 * * *';
    await launch(baseline, async invoke => {
        assert((await invoke('db:saveSchedule', 'DiskCleaner', cron, false)).success);
    });
    run(updater, '--update=' + feed, '--silent');
    await launch(version, async invoke => {
        assert((await invoke('db:querySchedules')).some(s => s.module === 'DiskCleaner' && s.cron_expr === cron && s.enabled === 0));
        console.log('Upgrade retained disabled schedule');
        await removeFixture(invoke);
    });
    await launch(version, async invoke => {
        const result = await invoke('registry:rollback');
        assert.equal(result.restored, 1);
        assert.deepEqual(result.failures, []);
        for (const [name, data] of Object.entries(values)) {
            assert.equal(ps("(Get-ItemProperty -LiteralPath 'Registry::" + key + "')." + name).trim(), data);
        }
        console.log('Restored all fixture values after restart');
    });
}

if (process.argv[2] === 'clean') {
    await install(version, feed);
    await launch(version, cleanup);
} else {
    assert.equal(process.argv[2], 'upgrade');
    await upgrade();
}
await uninstall(version);

const { test } = require('node:test');
const assert = require('node:assert');
const VoiceModule = require('../src/voice');

/** A voice that records what it says; `say` may be replaced to fail or to wait */
const setup = (t) => {
    const voice = new VoiceModule({ debug() {}, error() {} }, { voice: { backend: 'console' }, language: 'en' });
    const said = [];
    voice.speakToConsole = async (text) => { said.push(text); };
    t.after(() => { voice._stopped = true; clearTimeout(voice._nextTimer); });
    return { voice, said };
};
const queued = (voice) => voice.queue.map(item => item.text);

test('what matters most is said first, in the order it came', (t) => {
    const { voice } = setup(t);
    voice.speaking = true;
    voice.speak('weather');
    voice.speak('collision one', { priority: 'critical' });
    voice.speak('tide', { priority: 'low' });
    voice.announce('battery', 'high');
    voice.speak('collision two', { priority: 'critical' });
    assert.deepStrictEqual(queued(voice), ['collision one', 'collision two', 'battery', 'weather', 'tide']);
});

test('the queue is bounded, says a message once, and never drops the important ones', (t) => {
    const { voice } = setup(t);
    voice.speaking = true;
    voice.speak('drag', { priority: 'critical' });
    for (let i = 0; i < 40; i++) voice.speak(`news ${i}`);
    voice.speak('drag', { priority: 'critical' });
    assert.strictEqual(voice.queue.length, 12);
    assert.strictEqual(queued(voice)[0], 'drag');
    assert.strictEqual(queued(voice).filter(x => x === 'drag').length, 1);
    assert.ok(queued(voice).includes('news 39'));
});

test('do not disturb "safety" keeps the safety messages already waiting', (t) => {
    const { voice } = setup(t);
    voice.speaking = true;
    voice.speak('weather');
    voice.announce('depth', 'high', { safety: true });
    voice.setDnd('safety');
    assert.deepStrictEqual(queued(voice), ['depth']);
});

test('disabled or empty: nothing, even for announce()', (t) => {
    const { voice } = setup(t);
    voice.speaking = true;
    voice.announce('', 'high');
    voice.announce({ speech: 'x' }, 'high');
    voice.enabled = false;
    voice.announce('hello', 'high');
    assert.strictEqual(voice.queue.length, 0);
});

test('a voice that dies moves to the next one, and the message is still said', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { voice, said } = setup(t);
    let tries = 0;
    voice.backend = 'piper';
    voice.speakWithPiper = async () => { tries++; return false; };
    voice.testEspeak = async () => { throw new Error('not installed'); };
    voice.speak('drag', { priority: 'critical' });
    for (let i = 0; i < 20; i++) {
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(500);
    }
    assert.strictEqual(tries, 2);
    assert.strictEqual(voice.backend, 'console');
    assert.deepStrictEqual(said, ['drag']);
});

test('stop lets the farewell finish and says nothing after', async (t) => {
    const { voice, said } = setup(t);
    voice.speak('goodbye');
    await voice.stop();
    voice.speak('too late');
    assert.deepStrictEqual(said, ['goodbye']);
    assert.strictEqual(voice.queue.length, 0);
});

for (const [name, stdout, pending, speak, proc] of [
    ['Kokoro', '_onKokoroStdout', '_kokoroPending', 'speakWithKokoro', 'kokoroProc'],
    ['Piper', '_onPiperStdout', '_piperPending', '_speakWithPiperServer', 'piperProc']
]) {
    test(`${name}: an error or a hang is not "said"`, async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const { voice } = setup(t);
        voice[proc] = { killed: false, kill() {}, stdin: { write() {}, end() {} } };
        const answer = (marker) => {
            const said = voice[speak]('drag', {});
            voice[stdout](`__OCEARO_TTS__:${marker}\n`);
            return said;
        };
        assert.strictEqual(await answer('done'), true);
        assert.strictEqual(await answer('error'), false);
        const hung = voice[speak]('x'.repeat(1000), {});
        t.mock.timers.tick(100_000);
        assert.ok(voice[pending], 'a long briefing is not a hang');
        t.mock.timers.tick(200_000);
        assert.strictEqual(await hung, false);
    });
}

test('silent on the console after a sound failure, the voice is tried again and comes back', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { voice, said } = setup(t);
    let soundCard = false;
    const heard = [];
    voice.backend = 'piper';
    voice.speakWithPiper = async (text) => { if (soundCard) heard.push(text); return soundCard; };
    voice.testEspeak = async () => { throw new Error('not installed'); };
    const run = async () => {
        for (let i = 0; i < 20; i++) {
            await new Promise(resolve => setImmediate(resolve));
            t.mock.timers.tick(500);
        }
    };
    voice.speak('one', { priority: 'critical' });
    await run();
    voice.speak('two', { priority: 'critical' });
    await run();
    assert.deepStrictEqual([said, voice.backend], [['one', 'two'], 'console']);
    soundCard = true;
    voice.speak('three', { priority: 'critical' });
    await run();
    assert.deepStrictEqual([heard, voice.backend], [['three'], 'piper']);
});

test('without a language, the voice speaks French like the rest of the plugin', () => {
    const voice = new VoiceModule({ debug() {}, error() {} }, { voice: { backend: 'console' } });
    assert.deepStrictEqual([voice.lang, voice.backends.espeak.voice, voice.backends.piper.model], ['fr', 'fr', 'fr_FR-tom-medium']);
});

test('French: an apostrophe is not a compass point', () => {
    const { textUtils } = require('../src/common');
    assert.strictEqual(textUtils.cleanForTTS("S'il vente, n'attendez pas. N'oubliez pas le ris.", 'fr'), "S'il vente, n'attendez pas. N'oubliez pas le ris.");
    assert.strictEqual(textUtils.cleanForTTS('Vent de N', 'fr'), 'Vent de Nord');
});

test('Piper server: a sound card that refuses is reported as an error', (t) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { spawnSync } = require('node:child_process');
    if (spawnSync('python3', ['--version']).status !== 0) return t.skip('no python3');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ocearo-piper-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // A stand-in for Piper, and an `aplay` that plays nothing and ends with the code asked for
    fs.mkdirSync(path.join(dir, 'piper'));
    fs.writeFileSync(path.join(dir, 'piper', 'config.py'), 'class SynthesisConfig:\n    def __init__(self, **k): pass\n');
    fs.writeFileSync(path.join(dir, 'piper', '__init__.py'), `
class Chunk:
    audio_int16_bytes = b'0'
class PiperVoice:
    class config: sample_rate = 22050
    @staticmethod
    def load(*a, **k): return PiperVoice()
    def synthesize(self, *a): return [Chunk()]
`);
    fs.writeFileSync(path.join(dir, 'aplay'), '#!/bin/sh\ncat > /dev/null\nexit $APLAY_CODE\n', { mode: 0o755 });
    const answer = (code) => spawnSync('python3', [path.join(__dirname, '..', 'scripts', 'ocearo-piper-server.py'), '--model', path.join(dir, 'v.onnx')], {
        input: '{"text": "drag"}\n', encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: '1', APLAY_CODE: String(code) }
    }).stdout.trim().split('\n').at(-1);
    assert.strictEqual(answer(0), '__OCEARO_TTS__:done');
    assert.strictEqual(answer(1), '__OCEARO_TTS__:error');
});

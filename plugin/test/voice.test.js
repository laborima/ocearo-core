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

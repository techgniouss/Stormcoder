// The working strip in a real browser: its glyph and text share a centre line, and nothing
// sits between the last transcript element and the strip. The mock model stalls so the strip
// stays up long enough to show its elapsed time and the "still queued" hint.
import { launchChromium } from './browser.mjs';
import { startHost, startMock } from './harness.mjs';
import assert from 'node:assert/strict';

const mock = await startMock(async req => {
	// First call: prose plus a tool call, like the run in the report. Then the model stalls.
	if (!req.messages.some(m => m.role === 'tool') && req.tools?.some(t => t.function?.name === 'write_file')) {
		return { text: 'Cancel path is fine. Now the title change.', tool: { name: 'write_file', args: { path: 'a.txt', content: 'x\n' } } };
	}
	await new Promise(r => setTimeout(r, 30000));
	return 'Done.';
});
const host = await startHost({ mockPort: mock.port });
const browser = await launchChromium();
let failed = false;
try {
	const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
	await page.goto(host.url);
	const chat = page.frameLocator('#view-chat');
	await chat.locator('#input').waitFor();
	await chat.locator('.chat-tab').first().waitFor();
	await chat.locator('.seg-btn[data-value=agent]').click();
	await chat.locator('#input').fill('write a file');
	await chat.locator('#input').press('Enter');
	await chat.locator('.working .working-glyph svg').waitFor({ timeout: 15000 });

	/** Rects of the strip's parts and of every transcript child, as the page lays them out. */
	const measure = () => chat.locator('#messages').evaluate(box => {
		const r = e => { const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, height: b.height }; };
		const strip = box.querySelector('.working');
		// In the order they are seen: the strip is kept at the foot by its flex order, not by being moved.
		const kids = [...box.children].map(e => ({ cls: e.className, ...r(e), shown: getComputedStyle(e).display !== 'none' })).sort((a, b) => a.top - b.top);
		const visible = kids.filter(k => k.shown);
		const lastBefore = visible.at(-2);
		return {
			glyph: r(strip.querySelector('.working-glyph')),
			svg: r(strip.querySelector('.working-glyph svg')),
			line: r(strip.querySelector('.working-line')),
			word: r(strip.querySelector('.working-word')),
			strip: r(strip),
			last: visible.at(-1),
			gapAbove: lastBefore ? visible.at(-1).top - lastBefore.bottom : null,
			kids,
			padBottom: parseFloat(getComputedStyle(box).paddingBottom),
		};
	});
	const mid = b => (b.top + b.bottom) / 2;

	for (const when of ['early', 'late']) {
		if (when === 'late') {
			await chat.locator('.working-hint').waitFor({ timeout: 40000 });
		}
		const m = await measure();
		console.log(when, JSON.stringify({ glyph: m.glyph, svg: m.svg, line: m.line, word: m.word, gapAbove: m.gapAbove, kids: m.kids.map(k => [k.cls, Math.round(k.height), k.shown]) }));
		assert.ok(m.last.cls.includes('working'), `the strip is the last visible child (${when})`);
		assert.ok(Math.abs(mid(m.glyph) - mid(m.line)) <= 1.5, `glyph and text share a centre line (${when}): ${mid(m.glyph)} vs ${mid(m.line)}`);
		assert.ok(Math.abs(mid(m.svg) - mid(m.word)) <= 6, `drawing and word are level (${when}): ${mid(m.svg)} vs ${mid(m.word)}`);
		assert.ok(m.gapAbove === null || m.gapAbove <= 40, `no blank run above the strip (${when}): ${m.gapAbove}px`);
	}
	console.log('working-strip-e2e: ok');
} catch (e) {
	failed = true;
	console.error(e);
} finally {
	await browser.close();
	host.stop?.();
	mock.close();
	process.exit(failed ? 1 : 0);
}

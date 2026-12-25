/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Masks credentials in a reply while it streams. The patterns need a whole key, and a streamed
 * piece is a few characters, so scrubbing each piece on its own matched nothing and the key reached
 * the phone in clear until the finished step replaced it. {@link StreamScrubber} joins the pieces
 * and holds back the end of the text while it could still be the start of a credential.
 */

/** The longest unfinished word held back. A longer unbroken run is let go once scrubbed as it stands. */
const MAX_HELD_CHARS = 4096;
/** The longest unfinished private key block held back; past it the rest is dropped until its end marker. */
const MAX_KEY_BLOCK_CHARS = 16 * 1024;

/** How far back {@link SECRET_LEAD} is looked for. */
const MAX_LEAD_CHARS = 200;

/** A word that says the next one is a secret (`Bearer …`, `password = …`), at the end of the text so far. */
const SECRET_LEAD = /(?:\b(?:Bearer|Basic)|[\w-]*(?:api[_-]?key|secret|token|passw(?:or)?d|passwd|authorization|(?:private|access)[_-]?key)[\w-]*["']?\s*[:=]?\s*["']?)\s*$/i;
const KEY_BEGIN = /-----BEGIN [A-Z ]*(?:PRIVATE KEY-----)?[A-Z -]*$|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const KEY_END = /-----END [A-Z ]*PRIVATE KEY-----/;

/** Where `text` must be cut so that everything from the cut on is held until more arrives. */
function holdFrom(text: string): number {
	const begin = KEY_BEGIN.exec(text);
	if (begin && !KEY_END.test(text.slice(begin.index))) {
		return begin.index;
	}
	const word = /\S*$/.exec(text)?.index ?? text.length;
	// Only the last stretch is looked at: a lead-in is short, and the pattern is slow on long text.
	const from = Math.max(0, word - MAX_LEAD_CHARS);
	const lead = SECRET_LEAD.exec(text.slice(from, word));
	return lead ? from + lead.index : word;
}

/** One reply's text on its way out; see the file doc. */
export class StreamScrubber {
	private held = '';
	private inKeyBlock = false;

	constructor(private readonly scrub: (text: string) => string) { }

	/** Adds a piece of the reply and returns what is safe to send now (possibly nothing yet). */
	push(piece: string): string {
		let text = this.held + piece;
		this.held = '';
		if (this.inKeyBlock) {
			const end = KEY_END.exec(text);
			if (!end) {
				this.held = text.slice(-64); // enough to recognise an end marker split across pieces
				return '';
			}
			this.inKeyBlock = false;
			text = text.slice(end.index + end[0].length);
		}
		const cut = holdFrom(text);
		const held = text.slice(cut);
		const isKeyBlock = /^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(held);
		if (isKeyBlock && held.length > MAX_KEY_BLOCK_CHARS) {
			this.inKeyBlock = true;
			return this.scrub(text);
		}
		if (!isKeyBlock && held.length > MAX_HELD_CHARS) {
			return this.scrub(text);
		}
		this.held = held;
		return this.scrub(text.slice(0, cut));
	}

	/** Releases what is held, scrubbed: the reply, or this part of it, is over. */
	flush(): string {
		const rest = this.inKeyBlock ? '' : this.held;
		this.held = '';
		this.inKeyBlock = false;
		return this.scrub(rest);
	}
}

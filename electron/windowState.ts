/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/** A rectangle on the desktop, in the system's units. */
export interface Rect { x: number; y: number; width: number; height: number }

/** What `window.json` holds. The size is absent until a window has been closed or moved once. */
export interface WindowState {
	x?: number;
	y?: number;
	width?: number;
	height?: number;
	maximized?: boolean;
	fullscreen?: boolean;
	theme?: 'light' | 'dark';
}

export const MIN_WIDTH = 720;
export const MIN_HEIGHT = 520;

/**
 * Reads saved window state, keeping only what is sane. The size must be usable and the
 * position on a connected display; `maximized` and `fullscreen` stand on their own, so a
 * window that was always closed maximised comes back that way. `workAreas` are the displays.
 */
export function restoreWindowState(raw: unknown, workAreas: readonly Rect[]): WindowState {
	const r = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {};
	const num = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : undefined;
	const out: WindowState = { maximized: r.maximized === true, fullscreen: r.fullscreen === true };
	if (r.theme === 'light' || r.theme === 'dark') {
		out.theme = r.theme;
	}
	const width = num(r.width);
	const height = num(r.height);
	if (width === undefined || height === undefined || width < MIN_WIDTH || height < MIN_HEIGHT || width > 20_000 || height > 20_000) {
		return out;
	}
	out.width = width;
	out.height = height;
	const x = num(r.x);
	const y = num(r.y);
	// At least a corner of the title area must be visible, or the window opens where nobody can reach it.
	if (x !== undefined && y !== undefined && workAreas.some(a => x + width > a.x + 80 && x < a.x + a.width - 80 && y >= a.y - 20 && y < a.y + a.height - 80)) {
		out.x = x;
		out.y = y;
	}
	return out;
}

/** The part of a window that {@link captureWindowState} reads. */
export interface WindowGeometry {
	isMaximized(): boolean;
	isFullScreen(): boolean;
	isMinimized(): boolean;
	/** The size to come back to: unlike `getBounds`, not the screen's when maximised or full screen. */
	getNormalBounds(): Rect;
}

/** Where a window was asked to open, and where the system then put it. */
export interface Placement {
	readonly asked: Partial<Rect>;
	readonly got: Rect;
}

/** A difference this small between two readings is rounding, not the user. */
const ROUNDING = 2;

/**
 * What to save for a window. Minimised says nothing about maximised, so then the earlier answer is kept.
 *
 * With the display scaled to 125 or 150 percent the system rounds a size up to whole pixels, so a
 * window opens a few units larger than asked. Saving that made it grow at every start: a side the
 * user has not changed since is saved as it was asked for.
 */
export function captureWindowState(window: WindowGeometry, prior: WindowState | undefined, placed?: Placement): WindowState {
	const now = window.getNormalBounds();
	const side = (key: keyof Rect): number => {
		const asked = placed?.asked[key];
		return asked !== undefined && Math.abs(now[key] - placed!.got[key]) <= ROUNDING ? asked : now[key];
	};
	const minimized = window.isMinimized();
	return {
		x: side('x'), y: side('y'), width: side('width'), height: side('height'),
		maximized: minimized ? prior?.maximized === true : window.isMaximized(),
		fullscreen: minimized ? prior?.fullscreen === true : window.isFullScreen(),
		theme: prior?.theme,
	};
}

/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The Claude Agent SDK versions this integration was written and tested against (`major.minor`).
 * Kept apart from the engine so the installer, which needs only this, depends on nothing else.
 */
export const TESTED_SDK_SERIES = '0.3';

/**
 * The newest SDK release this Stormcoder was checked against. The harness changes its behaviour within a
 * series (tools renamed, commands moved to the background), so the installer never takes a newer one: two
 * people on the same Stormcoder get the same engine. Raise it only after the checks in docs/ENGINES.md
 * section 7.3 pass. The engine behind it was run as `claude` 2.1.357.
 */
export const TESTED_SDK_VERSION = '0.3.357';

/** Whether an installed version is one this Stormcoder knows: same series, and not newer than the tested release. */
export function isTestedSdk(version: string): boolean {
	const [, series, patch] = /^(\d+\.\d+)\.(\d+)$/.exec(version) ?? [];
	return series === TESTED_SDK_SERIES && Number(patch) <= Number(TESTED_SDK_VERSION.split('.')[2]);
}

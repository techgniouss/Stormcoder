/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stormcoder contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Variables an agent process started by Stormcoder (the Claude Code engine, the Codex reviewer) may
 * inherit: what a shell, a git command and a proxy need to work. Everything else, above all provider
 * API keys and cloud credentials, is dropped, so neither the process nor the commands it runs can
 * read a secret the user gave Stormcoder.
 */
const ENV_ALLOW = /^(PATH|HOME|USER|USERNAME|LOGNAME|SHELL|TERM|LANG|LC_[A-Z]+|TZ|TMPDIR|TEMP|TMP|TEMPDIR|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|XDG_[A-Z_]+|SSH_AUTH_SOCK|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|GIT_[A-Z_]+|DISPLAY|WAYLAND_DISPLAY)$/i;

/**
 * The allow-listed subset of `parent`, plus any `extra` names the caller explicitly vouches for
 * (for example a tool's own config-folder variable).
 */
export function allowlistedEnv(parent: NodeJS.ProcessEnv, extra: readonly string[] = []): Record<string, string> {
	const wanted = new Set(extra.map(name => name.toUpperCase()));
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(parent)) {
		if (value !== undefined && (ENV_ALLOW.test(key) || wanted.has(key.toUpperCase()))) {
			env[key] = value;
		}
	}
	return env;
}

/**
 * Where build tools and language runtimes are found and how they are set up. A command the agent runs
 * needs these as much as one typed in a terminal does: without `JAVA_HOME` a Gradle build fails.
 */
const TOOLCHAIN = new RegExp(`^(${[
	// Java, Android, Kotlin, Flutter
	'JAVA_HOME', 'JDK_HOME', 'JRE_HOME', 'JAVA_(?:OPTS|TOOL_OPTIONS)', 'JDK_JAVA_OPTIONS', 'M2(?:_HOME)?', 'MAVEN_(?:HOME|OPTS)', 'GRADLE_(?:HOME|USER_HOME|OPTS)',
	'ANDROID_[A-Z_]+', 'KOTLIN_HOME', 'FLUTTER_(?:ROOT|HOME)', 'PUB_CACHE', 'SDKMAN_DIR',
	// Python
	'VIRTUAL_ENV', 'CONDA_[A-Z_0-9]+', 'PYENV_[A-Z_]+', 'PYTHON[A-Z]+', 'POETRY_(?:HOME|CACHE_DIR|VIRTUALENVS_[A-Z_]+)', 'UV_(?:CACHE_DIR|PYTHON|PROJECT_ENVIRONMENT)', 'PIPENV_[A-Z_]+',
	// JavaScript
	'NODE_(?:ENV|PATH)', 'NVM_[A-Z_]+', 'FNM_[A-Z_]+', 'VOLTA_HOME', 'N_PREFIX', 'PNPM_HOME', 'BUN_INSTALL', 'DENO_(?:DIR|INSTALL)', 'COREPACK_HOME', 'YARN_CACHE_FOLDER',
	// Go, Rust, .NET, C and C++
	'GO(?:PATH|ROOT|BIN|FLAGS|MODCACHE|CACHE|PRIVATE|PROXY|SUMDB|TOOLCHAIN|OS|ARCH)', 'CGO_[A-Z_]+', 'CARGO_(?:HOME|TARGET_DIR|BUILD_[A-Z_]+)', 'RUSTUP_[A-Z_]+', 'RUSTFLAGS',
	'DOTNET_[A-Z_]+', 'DOTNET_ROOT\\(X86\\)', 'NUGET_PACKAGES', 'MSBUILD[A-Z]*', 'VC[A-Z]*DIR', 'VS[A-Z]*DIR', 'VSCMD_[A-Z_]+', 'VISUALSTUDIOVERSION', 'WINDOWSSDK[A-Z]+', 'INCLUDE', 'LIB', 'LIBPATH',
	'VCPKG_ROOT', 'CMAKE_[A-Z_]+', 'CC', 'CXX', 'CFLAGS', 'CPPFLAGS', 'CXXFLAGS', 'LDFLAGS', 'PKG_CONFIG_PATH', 'LD_LIBRARY_PATH', 'SDKROOT', 'DEVELOPER_DIR',
	// Ruby, PHP, version managers, containers
	'RBENV_[A-Z_]+', 'GEM_(?:HOME|PATH)', 'BUNDLE_(?:PATH|GEMFILE)', 'COMPOSER_HOME', 'PHPRC', 'PHP_INI_SCAN_DIR', 'ASDF_[A-Z_]+', 'MISE_[A-Z_]+', 'HOMEBREW_(?:PREFIX|CELLAR|REPOSITORY)',
	'DOCKER_(?:HOST|CONTEXT|CONFIG|BUILDKIT)', 'KUBECONFIG',
	// Windows itself, and the harness's own setting for a Git Bash that is not in the usual place
	'CLAUDE_CODE_GIT_BASH_PATH', 'PROGRAMW6432', 'COMMONPROGRAM(?:FILES|W6432)', 'COMMONPROGRAMFILES\\(X86\\)', 'ALLUSERSPROFILE', 'PUBLIC', 'PROCESSOR_[A-Z0-9_]+', 'NUMBER_OF_PROCESSORS', 'OS',
	'COMPUTERNAME', 'USERDOMAIN', 'PSMODULEPATH', 'CHOCOLATEYINSTALL', 'SCOOP', 'MSYSTEM', 'WSL_DISTRO_NAME', 'WSL_INTEROP',
	// The rest of a terminal
	'EDITOR', 'PAGER', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'CI', 'MANPATH', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS',
].join('|')})$`, 'i');

/** A name that says it holds a secret, whatever family it belongs to (`PIPENV_PYPI_TOKEN`). */
const SECRET_NAME = /TOKEN|SECRET|PASSW|PASSPHRASE|CREDENTIAL|API_?KEY|ACCESS_?KEY|_KEY$|AUTH(?!ORITY)/i;

/** A login written into an address (`https://user:password@host`) or an option (`-Dhttps.proxyPassword=x`). */
const SECRET_VALUE = /:\/\/[^/\s:@]*:[^/\s@]+@|(?:password|passwd|secret|token|api_?key)\s*[=:]/i;

/** The {@link TOOLCHAIN} subset of `parent`, without anything that names or holds a secret. */
export function toolchainEnv(parent: NodeJS.ProcessEnv): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(parent)) {
		if (value !== undefined && TOOLCHAIN.test(key) && !SECRET_NAME.test(key) && !SECRET_VALUE.test(value)) {
			env[key] = value;
		}
	}
	return env;
}

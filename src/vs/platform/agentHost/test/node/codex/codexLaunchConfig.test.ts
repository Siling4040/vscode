/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CODEX_COPILOT_MODEL_PROVIDER } from '../../../common/codexModelSelection.js';
import { buildCodexResumeParams, codexPermissionProfileOverrides, codexPermissionProfileReadRoots } from '../../../node/codex/codexLaunchConfig.js';

suite('CodexLaunchConfig', () => {
	ensureNoDisposablesAreLeakedInTestSuite();




	test('adds client skill read access without overriding the profiles existing restrictions', () => {
		assert.deepStrictEqual(codexPermissionProfileReadRoots(['/plugins/cache'], 'darwin'), {
			'permissions.vscode-workspace.filesystem': {
				':minimal': 'read',
				':workspace_roots': { '.': 'write', '.git': 'read', '.agents': 'read', '.codex': 'read' },
				':tmpdir': 'write',
				'/plugins/cache': 'read',
			},
		});
	});


	test('keeps the Linux runtime readable through inherited skill profiles without granting SDK directory access', () => {
		const linuxProfiles = codexPermissionProfileOverrides('/sdk/codex', 'linux');
		const linuxProfile = linuxProfiles[1];
		const macProfile = codexPermissionProfileOverrides('/sdk/codex', 'darwin')[1];
		const windowsProfiles = codexPermissionProfileOverrides('/sdk/codex', 'win32');
		const windowsProfile = windowsProfiles[1];
		assert.deepStrictEqual({
			linux: linuxProfile,
			linuxWorkspace: linuxProfiles[2],
			skillOverrides: codexPermissionProfileReadRoots(['/plugins/cache'], 'linux'),
			mac: macProfile,
			windows: windowsProfiles,
			temp: [linuxProfile, macProfile, windowsProfile].map(profile => [profile.includes('":tmpdir" = "write"'), profile.includes('":slash_tmp" = "read"')]),
		}, {
			linux: 'permissions.vscode-runtime={ filesystem = { ":minimal" = "read", ":workspace_roots" = { "." = "write", ".git" = "read", ".agents" = "read", ".codex" = "read" }, ":tmpdir" = "write", ":slash_tmp" = "read", "/sdk/codex" = "read" }, network = { enabled = false } }',
			linuxWorkspace: 'permissions.vscode-workspace={ extends = "vscode-runtime" }',
			skillOverrides: {
				'permissions.vscode-workspace.filesystem': {
					':minimal': 'read',
					':workspace_roots': { '.': 'write', '.git': 'read', '.agents': 'read', '.codex': 'read' },
					':tmpdir': 'write',
					':slash_tmp': 'read',
					'/plugins/cache': 'read',
				},
			},
			mac: 'permissions.vscode-workspace={ filesystem = { ":minimal" = "read", ":workspace_roots" = { "." = "write", ".git" = "read", ".agents" = "read", ".codex" = "read" }, ":tmpdir" = "write" }, network = { enabled = false } }',
			windows: [
				'default_permissions="vscode-workspace"',
				'permissions.vscode-workspace={ extends = ":workspace", network = { enabled = false } }',
				'permissions.vscode-workspace-network={ extends = "vscode-workspace", network = { enabled = true } }',
				'permissions.vscode-workspace-read-only={ extends = ":read-only" }',
			],
			temp: [[true, true], [true, false], [false, false]],
		});
	});

	test('resume explicitly binds each session model and provider', () => {
		assert.deepStrictEqual(buildCodexResumeParams({ modelProvider: 'openai', modelId: 'native-model' }, 'thread-a', {}, undefined, {}, undefined, true), {
			threadId: 'thread-a',
			model: 'native-model',
			modelProvider: 'openai',
			config: { 'features.default_mode_request_user_input': true, 'features.image_generation': true },
		});
		assert.deepStrictEqual(buildCodexResumeParams({ modelProvider: CODEX_COPILOT_MODEL_PROVIDER, modelId: 'copilot-model' }, 'thread-b', { GitHub: { url: 'https://api.githubcopilot.com/mcp/' } }), {
			threadId: 'thread-b',
			model: 'copilot-model',
			modelProvider: CODEX_COPILOT_MODEL_PROVIDER,
			config: { 'features.default_mode_request_user_input': true, 'features.image_generation': false, mcp_servers: { GitHub: { url: 'https://api.githubcopilot.com/mcp/' } } },
		});
		assert.deepStrictEqual(buildCodexResumeParams({ modelProvider: 'openai', modelId: 'native-model' }, 'thread-c', {}, undefined, {
			agents: { Reviewer: { description: 'Reviews', config_file: '/tmp/reviewer.toml' } },
		}, 'Use the selected reviewer instructions.'), {
			threadId: 'thread-c',
			model: 'native-model',
			modelProvider: 'openai',
			config: { agents: { Reviewer: { description: 'Reviews', config_file: '/tmp/reviewer.toml' } }, 'features.default_mode_request_user_input': true, 'features.image_generation': false },
			developerInstructions: 'Use the selected reviewer instructions.',
		});
		assert.deepStrictEqual(buildCodexResumeParams({ modelProvider: 'custom-provider', modelId: 'custom-model' }, 'thread-c', {}, ['/repo-a', '/repo-b']), {
			threadId: 'thread-c',
			model: 'custom-model',
			modelProvider: 'custom-provider',
			cwd: '/repo-a',
			runtimeWorkspaceRoots: ['/repo-a', '/repo-b'],
			config: { 'features.default_mode_request_user_input': true, 'features.image_generation': false },
		});
		assert.deepStrictEqual(buildCodexResumeParams({ modelProvider: 'openai', modelId: 'native-model' }, 'thread-d', {}, ['/repo'], {}, undefined, false, {
			approvalPolicy: 'on-request',
			approvalsReviewer: 'auto_review',
			permissions: 'vscode-workspace',
		}), {
			threadId: 'thread-d',
			model: 'native-model',
			modelProvider: 'openai',
			cwd: '/repo',
			runtimeWorkspaceRoots: ['/repo'],
			approvalPolicy: 'on-request',
			approvalsReviewer: 'auto_review',
			permissions: 'vscode-workspace',
			config: { 'features.default_mode_request_user_input': true, 'features.image_generation': false },
		});
	});
});

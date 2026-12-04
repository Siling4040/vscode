/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../../../base/test/common/utils.js';
import { ResolveSessionConfigResult } from '../../../../../../../platform/agentHost/common/state/protocol/commands.js';
import { getAgentHostSessionPermissionConfig, getAgentHostSessionPermissionId, getAgentHostSessionPermissionOptions } from '../../browser/agentHostSessionPermissions.js';

suite('AgentHostSessionPermissions', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('captures exact native permissions without silently changing unknown values', () => {
		assert.deepStrictEqual({
			unknown: getAgentHostSessionPermissionId({ schema: { type: 'object', properties: {} }, values: {} }),
			native: getAgentHostSessionPermissionId({
				schema: { type: 'object', properties: { approvalMode: { type: 'string', title: 'Approval', enum: ['manual', 'allow-all'] } } },
				values: { approvalMode: 'allow-all' },
			}),
		}, { unknown: undefined, native: 'autoApprove' });
	});

	test('exposes exact provider choices and maps allow-all permissions without bypassing policy', () => {
		assert.deepStrictEqual({
			copilotOptions: getAgentHostSessionPermissionOptions('copilotcli', false, true).map(option => ({ id: option.id, label: option.label, default: option.isDefault, allowAll: option.isAllowAll, comparisonModeId: option.comparisonModeId })),
			copilotDefault: getAgentHostSessionPermissionConfig('copilotcli', 'default', false, true),
			copilotAllowAll: getAgentHostSessionPermissionConfig('copilotcli', 'autoApprove', false, true),
			copilotAssisted: getAgentHostSessionPermissionConfig('copilotcli', 'assisted', false, true),
			policyRestricted: getAgentHostSessionPermissionConfig('copilotcli', 'autoApprove', true, true),
			unknownPermission: getAgentHostSessionPermissionConfig('codex', 'future', false, true),
		}, {
			copilotOptions: [
				{ id: 'default', label: 'Manual permissions', default: true, allowAll: undefined, comparisonModeId: undefined },
				{ id: 'assisted', label: 'Assisted permissions', default: undefined, allowAll: undefined, comparisonModeId: undefined },
				{ id: 'autoApprove', label: 'Allow all', default: undefined, allowAll: true, comparisonModeId: undefined },
			],
			copilotDefault: { mode: 'interactive', autoApprove: 'default' },
			copilotAllowAll: { mode: 'interactive', autoApprove: 'autoApprove' },
			copilotAssisted: { mode: 'interactive', autoApprove: 'assisted' },
			policyRestricted: undefined,
			unknownPermission: undefined,
		});
	});

	for (const agentProvider of ['copilotcli', 'conforming-host']) {
		test(`maps advertised approval aliases for ${agentProvider}`, () => {
			const config: ResolveSessionConfigResult = {
				schema: {
					type: 'object', properties: {
						approvalMode: { type: 'string', title: 'Approvals', enum: ['manual', 'assisted', 'allow-all'] },
						effectiveApprovalMode: { type: 'string', title: 'Effective approvals', readOnly: true },
						availableApprovalModes: { type: 'array', title: 'Available approvals', readOnly: true },
					}
				},
				values: { approvalMode: 'allow-all', effectiveApprovalMode: 'assisted', availableApprovalModes: ['manual', 'assisted'] },
			};
			assert.deepStrictEqual({
				current: getAgentHostSessionPermissionId(config),
				choices: getAgentHostSessionPermissionOptions(agentProvider, false, true, config).map(option => option.id),
				manual: getAgentHostSessionPermissionConfig(agentProvider, 'default', false, true, config),
				assisted: getAgentHostSessionPermissionConfig(agentProvider, 'assisted', false, true, config),
				unavailable: getAgentHostSessionPermissionConfig(agentProvider, 'autoApprove', false, true, config),
				policyRestricted: getAgentHostSessionPermissionConfig(agentProvider, 'assisted', true, true, config),
			}, {
				current: 'assisted', choices: ['default', 'assisted'],
				manual: { approvalMode: 'manual' }, assisted: { approvalMode: 'assisted' },
				unavailable: undefined, policyRestricted: undefined,
			});
		});
	}

	test('does not write read-only approval settings or fall through a malformed canonical property', () => {
		const config: ResolveSessionConfigResult = {
			schema: {
				type: 'object', properties: {
					approvalMode: { type: 'string', title: 'Approvals', enum: ['manual', 'allow-all'], readOnly: true },
				}
			},
			values: { approvalMode: 'manual' },
		};
		const malformed: ResolveSessionConfigResult = {
			...config,
			schema: {
				type: 'object', properties: {
					autoApprove: { type: 'boolean', title: 'Approvals' },
					approvalMode: { ...config.schema.properties.approvalMode, readOnly: false },
				}
			},
		};
		assert.deepStrictEqual({
			readOnly: getAgentHostSessionPermissionConfig('conforming-host', 'default', false, true, config),
			malformed: getAgentHostSessionPermissionConfig('conforming-host', 'default', false, true, malformed),
		}, { readOnly: undefined, malformed: undefined });
	});

});

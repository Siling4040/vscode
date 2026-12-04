/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { readAttachmentDetail, withAttachmentDetail } from '../../common/meta/attachmentMeta.js';
import { isPolicyResolutionErrorData, readErrorDetail, toPolicyResolutionErrorData } from '../../common/meta/errorMeta.js';
import { readAgentMessagePresentation, withMessageHiddenFromTranscript, withMessageRequestHiddenFromTranscript } from '../../common/meta/agentMessageMeta.js';
import { readAgentModelCallDetail } from '../../common/meta/agentModelCallMeta.js';
import { createPricingMetaFromBilling, normalizeCAPIBilling, readAgentModelPricingMeta } from '../../common/meta/agentModelMeta.js';
import { readAgentPermissionRequestMeta, withPermissionDiff } from '../../common/meta/agentPermissionRequestMeta.js';
import { readAgentToolOutputDelta, readToolCallMeta, withAgentToolPreferences } from '../../common/meta/agentToolCallMeta.js';
import { readAgentContextUsage, readUsageInfoMeta } from '../../common/meta/agentUsageMeta.js';
import { readCustomizationTeamProvided, withCustomizationTeamProvided } from '../../common/meta/customizationTeamMeta.js';
import { MessageAttachmentKind, MessageKind, type Message, type ToolDefinition } from '../../common/state/protocol/state.js';

function readerMatrix<T>(name: string, read: (meta: Record<string, unknown> | undefined) => T, absent: T, cases: { name: string; meta: Record<string, unknown>; expected: T }[]): void {
	suite(name, () => {
		for (const entry of [
			{ name: 'absent metadata', meta: undefined, expected: absent },
			{ name: 'empty metadata', meta: {}, expected: absent },
			{ name: 'unrelated metadata', meta: { future: { enabled: true } }, expected: absent },
			...cases,
		]) {
			test(entry.name, () => assert.deepStrictEqual(read(entry.meta), entry.expected));
		}
	});
}

suite('Metadata compatibility', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('normalizes legacy nano-AIU, tiered credit and SDK prices to credits per million tokens', () => {
		const prices = (billing: object) => createPricingMetaFromBilling(normalizeCAPIBilling(billing));
		assert.deepStrictEqual([
			prices({ token_prices: { batch_size: 1_000_000, input_price: 200_000_000_000, output_price: 1_000_000_000_000, cache_price: 10_000_000_000 } }),
			prices({ token_prices: { batch_size: 1000, input_price: 200_000_000, output_price: 1_000_000_000, cache_price: 0 } }),
			prices({ token_prices: { batch_size: 1_000_000, default: { input_price: 200, output_price: 1000, cache_read_price: 10, cache_write_price: 250 } } }),
			prices({ tokenPrices: { inputPrice: 200, outputPrice: 1000, cacheReadPrice: 10, cacheWritePrice: 250 } }),
		], [
			{ inputCost: 200, outputCost: 1000, cacheCost: 10 },
			{ inputCost: 200, outputCost: 1000, cacheCost: 0 },
			{ inputCost: 200, outputCost: 1000, cacheCost: 10, cacheWriteCost: 250 },
			{ inputCost: 200, outputCost: 1000, cacheCost: 10, cacheWriteCost: 250 },
		]);
	});

	test('policy errors survive JSON without classifying absent or malformed metadata', () => {
		const invalid = [undefined, null, {}, [], { _meta: null }, { _meta: [] }, { _meta: { 'vscode.policyResolutionFailed': 'true' } }, { _meta: { 'vscode.policyResolutionFailed': false } }];
		assert.deepStrictEqual({
			wire: JSON.parse(JSON.stringify(toPolicyResolutionErrorData())),
			valid: isPolicyResolutionErrorData(JSON.parse(JSON.stringify(toPolicyResolutionErrorData()))),
			invalid: invalid.map(isPolicyResolutionErrorData),
		}, { wire: { _meta: { 'vscode.policyResolutionFailed': true } }, valid: true, invalid: invalid.map(() => false) });
	});

	test('permission diffs are additive and do not change native VS Code presentation', () => {
		const original = { toolKind: 'read', mcpServerName: 'server' };
		const meta = withPermissionDiff(original, '--- a/file\n+++ b/file\n');
		assert.deepStrictEqual({
			meta,
			native: readToolCallMeta({ _meta: meta }),
			permission: readAgentPermissionRequestMeta({ _meta: meta }),
			noDiff: withPermissionDiff(original, undefined),
			original,
		}, {
			meta: { ...original, permissionRequest: { diff: '--- a/file\n+++ b/file\n' } },
			native: original,
			permission: {},
			noDiff: original,
			original,
		});
	});

	const presentation = { hiddenFromTranscript: false, requestHiddenFromTranscript: false, systemInitiatedLabel: undefined };
	const message = (meta?: Record<string, unknown>): Message => ({ text: 'display', origin: { kind: MessageKind.User }, _meta: meta });
	readerMatrix('message presentation', meta => readAgentMessagePresentation(message(meta)), presentation, [
		{ name: 'VS Code', meta: { 'vscode.chat.requestHiddenFromTranscript': true }, expected: { ...presentation, requestHiddenFromTranscript: true } },
	]);

	const attachment = { type: 'selection', text: 'captured', future: { value: 1 } };
	readerMatrix('attachment detail', meta => readAttachmentDetail({ _meta: meta }), undefined, [
		{ name: 'VS Code-only attachments remain independent', meta: { browserView: { url: 'https://example.com' } }, expected: undefined },
	]);
	const forwarded = { fetchError: { type: 'failed', requestId: 'vscode' } };
	readerMatrix('error detail', meta => readErrorDetail({ _meta: meta }), undefined, [
		{ name: 'VS Code', meta: { chatError: forwarded }, expected: { kind: 'fetch', value: forwarded } },
	]);

	readerMatrix('usage', meta => readUsageInfoMeta({ inputTokens: 10, outputTokens: 3, _meta: meta }), {}, [
		{ name: 'VS Code preserves zero turn cost', meta: { cost: 0 }, expected: { cost: 0 } },
	]);
	const context = { currentTokens: 0, tokenLimit: 100, messagesLength: 0 };
	readerMatrix('context usage', meta => readAgentContextUsage({ _meta: meta }, undefined), undefined, [
	]);
	readerMatrix('model pricing', meta => readAgentModelPricingMeta({ id: 'model', provider: 'copilot', name: 'Model', _meta: meta }), {}, [
		{ name: 'VS Code preserves zero prices', meta: { inputCost: 0, category: 'lightweight' }, expected: { inputCost: 0, category: 'lightweight' } },
	]);
	readerMatrix('model-call detail', meta => {
		const detail = readAgentModelCallDetail({ inputTokens: 10, outputTokens: 3, _meta: meta });
		return detail && { providerCallId: detail.providerCallId, durationMs: detail.durationMs, timeToFirstTokenMs: detail.timeToFirstTokenMs };
	}, undefined, [
		{ name: 'VS Code correlation remains available', meta: { 'vscode.modelCall': { schemaVersion: 1, sdkSessionId: 'sdk', eventId: 'event', providerCallId: 'vs', durationMs: 0 } }, expected: { providerCallId: 'vs', durationMs: 0, timeToFirstTokenMs: undefined } },
	]);
	readerMatrix('tool presentation', meta => readToolCallMeta({ _meta: meta }), {}, [
		{ name: 'VS Code terminal', meta: { toolKind: 'terminal', language: 'shellscript', autoApproveBySetting: false }, expected: { toolKind: 'terminal', language: 'shellscript', autoApproveBySetting: false } },
		{ name: 'unknown VS Code kind', meta: { toolKind: 'future' }, expected: {} },
		{ name: 'portable MCP app metadata', meta: { ui: { resourceUri: 'ui://app', channel: 'mcp://server' } }, expected: { ui: { resourceUri: 'ui://app', channel: 'mcp://server' } } },
	]);
	readerMatrix('tool output', meta => readAgentToolOutputDelta({ _meta: meta }, {}, {}), undefined, [
	]);
	readerMatrix('legacy permission bridge', meta => readAgentPermissionRequestMeta({ _meta: meta }), {}, [
		{ name: 'VS Code tool kind remains authoritative', meta: { toolKind: 'read', permissionRequest: { kind: 'shell' } }, expected: {} },
		{ name: 'malformed VS Code does not fall through', meta: { toolKind: null, permissionRequest: { kind: 'shell' } }, expected: {} },
		{ name: 'unrecognized permission is generic', meta: { permissionRequest: { kind: 'path', accessKind: 'shell' } }, expected: {} },
	]);

	test('VS Code context attribution and tool rendering take precedence at either lifecycle stage', () => {
		assert.deepStrictEqual({
			context: readAgentContextUsage({ _meta: { 'copilot.usageInfo': context } }, { inputTokens: 10, outputTokens: 3, _meta: { contextAttribution: null } }),
			toolOutput: [null, 'terminal'].flatMap(toolKind => [
				readAgentToolOutputDelta({ _meta: { 'copilot.toolOutputDelta': 'output' } }, { _meta: { toolKind } }, {}),
				readAgentToolOutputDelta({ _meta: { 'copilot.toolOutputDelta': 'output' } }, {}, { _meta: { toolKind } }),
			]),
			legacyPrefix: readAgentMessagePresentation({ ...message({ 'copilot.visibility': 'internal' }), text: '<!-- vscode-hidden-from-transcript -->\ndisplay' }),
		}, {
			context: undefined, toolOutput: [undefined, undefined, undefined, undefined],
			legacyPrefix: { ...presentation, hiddenFromTranscript: true },
		});
	});

	test('public message visibility writers preserve legacy text and metadata without duplicating prefixes', () => {
		const original: Message = { ...message({ opaque: false }), text: 'continue' };
		const hidden = withMessageRequestHiddenFromTranscript(original, true);
		assert.deepStrictEqual({
			text: hidden.text, meta: hidden._meta, repeat: withMessageRequestHiddenFromTranscript(hidden, true).text,
			unchanged: withMessageRequestHiddenFromTranscript(original, false) === original,
			fullyHidden: withMessageRequestHiddenFromTranscript(withMessageHiddenFromTranscript(original, true), true)._meta,
		}, {
			text: '<!-- vscode-request-hidden-from-transcript -->\ncontinue',
			meta: { opaque: false, 'vscode.chat.requestHiddenFromTranscript': true },
			repeat: hidden.text, unchanged: true,
			fullyHidden: { opaque: false, 'vscode.chat.hiddenFromTranscript': true },
		});
	});
	test('attachment and tool writers preserve siblings and do not invent preferences', () => {
		const tool: ToolDefinition = { name: 'test', description: 'Test', inputSchema: { type: 'object' }, _meta: { opaque: 0 } };
		const value = withAttachmentDetail({ type: MessageAttachmentKind.Simple, label: 'selection', _meta: { opaque: false } }, attachment);
		assert.deepStrictEqual({
			attachment: value._meta,
			tool: withAgentToolPreferences(tool, { defer: 'never', availability: 'userChats' })._meta,
			noPreference: withAgentToolPreferences(tool, undefined) === tool,
		}, {
			attachment: { opaque: false, 'vscode.attachmentDetail': attachment },
			tool: { opaque: 0 },
			noPreference: true,
		});
	});

	const teamKey = 'vscode.customizationTeam';
	readerMatrix('customization Team provenance', meta => readCustomizationTeamProvided({ _meta: meta }), false, [
		{ name: 'provided', meta: JSON.parse(JSON.stringify(withCustomizationTeamProvided(undefined, true))), expected: true },
		{ name: 'explicitly not provided', meta: { [teamKey]: false }, expected: false },
		{ name: 'malformed', meta: { [teamKey]: 'true' }, expected: false },
	]);

	test('customization Team provenance writer preserves siblings and publishes nothing when there is nothing to say', () => {
		assert.deepStrictEqual({
			set: withCustomizationTeamProvided({ opaque: false }, true),
			cleared: withCustomizationTeamProvided({ opaque: false, [teamKey]: true }, false),
			nothing: withCustomizationTeamProvided(undefined, undefined),
		}, {
			set: { opaque: false, [teamKey]: true },
			cleared: { opaque: false },
			nothing: undefined,
		});
	});
});

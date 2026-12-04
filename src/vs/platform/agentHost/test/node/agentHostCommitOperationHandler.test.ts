/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import type { DisposableStore } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NullLogService } from '../../../log/common/log.js';
import { buildUncommittedChangesetUri } from '../../common/changesetUri.js';
import { buildChatUri, buildDefaultChatUri, SessionStatus, withSessionGitState, type ISessionFileDiff } from '../../common/state/sessionState.js';
import type { IDefaultBranch } from '../../common/agentHostGitService.js';
import { TestAgentHostGitService } from '../common/testAgentHostGitService.js';
import { AgentHostCommitOperationHandler } from '../../node/agentHostCommitOperationHandler.js';
import { AgentHostStateManager, creationTimeChatStorageResource } from '../../node/agentHostStateManager.js';
import { type IAgentHostUtilityChatCompletionRequest } from '../../node/agentHostUtilityModelService.js';
import { createRecordedUtilityModelService, type ITestUtilityCompletionRecorder, type ITestUtilityRequestOptions } from './agentServiceTestUtils.js';

class TestGitService extends TestAgentHostGitService {
	readonly calls: string[] = [];
	readonly workingDirectories: string[] = [];
	uncommitted = true;
	currentBranchName: string | undefined = 'feature/test';
	currentBranch: string | undefined = 'feature/test';
	diffs: readonly ISessionFileDiff[] | undefined = [{
		after: { uri: 'file:///repo/file.ts', content: { uri: 'file:///repo/file.ts' } },
		diff: { added: 1, removed: 0 },
	}];

	override async getCurrentBranch(): Promise<string | undefined> { return this.currentBranch; }
	async getCurrentBranchName(): Promise<string | undefined> { return this.currentBranchName; }
	override async getDefaultBranch(): Promise<IDefaultBranch | undefined> { return { name: 'main', startPoint: 'main' }; }
	override async getRepositoryRoot(): Promise<URI | undefined> { return URI.file('/repo'); }
	override async hasUncommittedChanges(workingDirectory: URI): Promise<boolean> {
		this.calls.push('hasUncommittedChanges');
		this.workingDirectories.push(workingDirectory.toString());
		return this.uncommitted;
	}
	override async commitAll(workingDirectory: URI, message: string): Promise<void> {
		this.calls.push(`commitAll:${message}`);
		this.workingDirectories.push(workingDirectory.toString());
		this.uncommitted = false;
	}
	override async computeSessionFileDiffs(workingDirectory: URI): Promise<readonly ISessionFileDiff[] | undefined> {
		this.calls.push('computeSessionFileDiffs');
		this.workingDirectories.push(workingDirectory.toString());
		return this.diffs;
	}
}

class TestCopilotApiService implements ITestUtilityCompletionRecorder {
	declare readonly _serviceBrand: undefined;

	readonly calls: { token: string; request: IAgentHostUtilityChatCompletionRequest; options?: ITestUtilityRequestOptions }[] = [];
	response = '```text\nUpdate session changes\n```';
	error: Error | undefined;

	async utilityChatCompletion(githubToken: string, request: IAgentHostUtilityChatCompletionRequest, options?: ITestUtilityRequestOptions): Promise<string> {
		this.calls.push({ token: githubToken, request, options });
		if (this.error) {
			throw this.error;
		}
		return this.response;
	}
}

function setup(disposables: Pick<DisposableStore, 'add'>, gitService: TestGitService, copilotApiService: TestCopilotApiService): { handler: AgentHostCommitOperationHandler; session: URI; stateManager: AgentHostStateManager } {
	const stateManager = disposables.add(new AgentHostStateManager(new NullLogService()));
	const session = URI.parse('agent:/session');
	stateManager.createSession({
		resource: session.toString(),
		provider: 'copilot',
		title: 'Session',
		status: SessionStatus.Idle,
		createdAt: new Date(1).toISOString(),
		modifiedAt: new Date(1).toISOString(),
		workingDirectories: [URI.file('/repo').toString()],
		defaultChat: buildDefaultChatUri(session.toString()),
	});
	stateManager.setSessionMeta(session.toString(), withSessionGitState(undefined, {
		branchName: 'feature/test',
		uncommittedChanges: 1,
	}));
	return {
		handler: new AgentHostCommitOperationHandler(sessionKey => stateManager.getSessionState(sessionKey), gitService, createRecordedUtilityModelService(copilotApiService), new NullLogService(), stateManager),
		session,
		stateManager,
	};
}

suite('AgentHostCommitOperationHandler', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	test('generates a commit message and commits all changes', async () => {
		const gitService = new TestGitService();
		const copilotApiService = new TestCopilotApiService();
		const { handler, session } = setup(disposables, gitService, copilotApiService);

		const result = await handler.invoke({ channel: buildUncommittedChangesetUri(buildDefaultChatUri(session.toString())), operationId: AgentHostCommitOperationHandler.OPERATION_COMMIT }, CancellationToken.None);

		assert.deepStrictEqual({
			message: result.message,
			gitCalls: gitService.calls,
			completion: copilotApiService.calls.map(call => ({ token: call.token, fileIncluded: call.request.messages.some(message => message.content.includes('file.ts')) })),
		}, {
			message: { markdown: 'Committed changes with message: `Update session changes`' },
			gitCalls: ['hasUncommittedChanges', 'computeSessionFileDiffs', 'commitAll:Update session changes'],
			completion: [{ token: 'gh-token', fileIncluded: true }],
		});
	});

	test('runs a peer-chat operation in the peer working directory', async () => {
		const gitService = new TestGitService();
		const { handler, session, stateManager } = setup(disposables, gitService, new TestCopilotApiService());
		const peer = buildChatUri(session.toString(), 'peer');
		stateManager.addChat(session.toString(), peer, creationTimeChatStorageResource(session.toString(), peer, buildDefaultChatUri(session.toString())), { workingDirectories: [URI.file('/peer-repo').toString()] });

		await handler.invoke({ channel: buildUncommittedChangesetUri(peer), operationId: AgentHostCommitOperationHandler.OPERATION_COMMIT }, CancellationToken.None);

		assert.deepStrictEqual(gitService.workingDirectories, ['file:///peer-repo', 'file:///peer-repo', 'file:///peer-repo']);
	});

	test('commits changes from a detached HEAD', async () => {
		const gitService = new TestGitService();
		gitService.currentBranchName = undefined;
		gitService.currentBranch = 'abc1234';
		const copilotApiService = new TestCopilotApiService();
		const { handler, session } = setup(disposables, gitService, copilotApiService);

		const result = await handler.invoke({ channel: buildUncommittedChangesetUri(session.toString()), operationId: AgentHostCommitOperationHandler.OPERATION_COMMIT }, CancellationToken.None);

		assert.deepStrictEqual({
			message: result.message,
			prompt: copilotApiService.calls[0]?.request.messages[1]?.content,
			gitCalls: gitService.calls,
		}, {
			message: { markdown: 'Committed changes with message: `Update session changes`' },
			prompt: `Repository: repo\nBranch: abc1234\nChanged files:\n- Create: ${URI.file('/repo/file.ts').fsPath} (+1 -0)`,
			gitCalls: ['hasUncommittedChanges', 'computeSessionFileDiffs', 'commitAll:Update session changes'],
		});
	});

	test('returns no-op success without generating a message or committing when the working tree is clean', async () => {
		const gitService = new TestGitService();
		gitService.uncommitted = false;
		const copilotApiService = new TestCopilotApiService();
		const { handler, session } = setup(disposables, gitService, copilotApiService);

		const result = await handler.invoke({ channel: buildUncommittedChangesetUri(session.toString()), operationId: AgentHostCommitOperationHandler.OPERATION_COMMIT }, CancellationToken.None);

		assert.deepStrictEqual({ message: result.message, gitCalls: gitService.calls, completionCalls: copilotApiService.calls.length }, {
			message: { markdown: 'No uncommitted changes to commit.' },
			gitCalls: ['hasUncommittedChanges'],
			completionCalls: 0,
		});
	});

	test('honors cancellation before mutating the repository', async () => {
		const gitService = new TestGitService();
		const copilotApiService = new TestCopilotApiService();
		const { handler, session } = setup(disposables, gitService, copilotApiService);
		const cts = disposables.add(new CancellationTokenSource());
		cts.cancel();

		await assert.rejects(
			() => handler.invoke({ channel: buildUncommittedChangesetUri(session.toString()), operationId: AgentHostCommitOperationHandler.OPERATION_COMMIT }, cts.token),
			/Commit operation was cancelled/,
		);

		assert.deepStrictEqual({ gitCalls: gitService.calls, completionCalls: copilotApiService.calls.length }, {
			gitCalls: [],
			completionCalls: 0,
		});
	});

});

/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../../base/test/common/utils.js';
import { IConfigurationService } from '../../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../../platform/configuration/test/common/testConfigurationService.js';
import { TestInstantiationService } from '../../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILogService, NullLogService } from '../../../../../../platform/log/common/log.js';
import { IAgentHostConnectionsService } from '../../../../../../platform/agentHost/common/agentHostConnectionsService.js';
import { ChatConfiguration, ChatViewSessionsOpenChatIn } from '../../../common/constants.js';
import { IAgentSession } from '../../../browser/agentSessions/agentSessionsModel.js';
import { openSession, openSessionByResource, ISessionOpenerParticipant, sessionOpenerRegistry } from '../../../browser/agentSessions/agentSessionsOpener.js';
import { IAgentSessionsService } from '../../../browser/agentSessions/agentSessionsService.js';
import { IChatSessionsService } from '../../../common/chatSessionsService.js';
import { ChatViewPaneTarget, IChatWidget, IChatWidgetService } from '../../../browser/chat.js';
import { INotificationService } from '../../../../../../platform/notification/common/notification.js';
import { ACTIVE_GROUP, SIDE_GROUP } from '../../../../../services/editor/common/editorService.js';
import { IWorkbenchEnvironmentService } from '../../../../../services/environment/common/environmentService.js';

suite('AgentSessionsOpener', () => {

	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	/** The opener consults the agent host to redirect legacy Copilot CLI resources. */
	function stubAgentHost(instantiationService: TestInstantiationService): void {
		instantiationService.stub(IAgentHostConnectionsService, upcastPartial<IAgentHostConnectionsService>({ ambientConnection: undefined }));
	}

	test('lets a participant handle a resource before legacy session lookup', async () => {
		const instantiationService = disposables.add(new TestInstantiationService());
		instantiationService.stub(ILogService, new NullLogService());
		stubAgentHost(instantiationService);
		const resource = URI.parse('test-session://provider/session');
		let handledResource: URI | undefined;
		const participant: ISessionOpenerParticipant = {
			handleOpenSession: async () => false,
			handleOpenSessionResource: async (_accessor, candidate) => {
				handledResource = candidate;
				return true;
			},
		};
		const registration = sessionOpenerRegistry.registerParticipant(participant);

		try {
			await instantiationService.invokeFunction(openSessionByResource, resource);
		} finally {
			registration.dispose();
		}

		assert.strictEqual(handledResource, resource);
	});

	test('falls back to the legacy session opener when no participant handles the resource', async () => {
		const instantiationService = disposables.add(new TestInstantiationService());
		instantiationService.stub(ILogService, new NullLogService());
		stubAgentHost(instantiationService);
		const resource = URI.parse('test-session://provider/session');
		const session = upcastPartial<IAgentSession>({ resource });
		let resolvedResource: URI | undefined;
		instantiationService.stub(IAgentSessionsService, upcastPartial<IAgentSessionsService>({
			getSession: candidate => {
				resolvedResource = candidate;
				return session;
			},
		}));
		let handledSession: IAgentSession | undefined;
		const participant: ISessionOpenerParticipant = {
			handleOpenSession: async (_accessor, candidate) => {
				handledSession = candidate;
				return true;
			},
		};
		const registration = sessionOpenerRegistry.registerParticipant(participant);

		try {
			await instantiationService.invokeFunction(openSessionByResource, resource);
		} finally {
			registration.dispose();
		}

		assert.deepStrictEqual({ resolvedResource, handledSession }, { resolvedResource: resource, handledSession: session });
	});



	test('a list click opens the session in an editor when chat.viewSessions.openChatIn is editorArea, like a file: in the active group, or to the side with a modifier', async () => {
		const resource = URI.parse('test-session://provider/session');
		const session = upcastPartial<IAgentSession>({ resource, providerType: 'test-session', label: 'Session', setRead: () => { } });
		const open = async (openInEditor: boolean, existing: 'none' | 'chatView' | 'editor', sideBySide = false) => {
			const instantiationService = disposables.add(new TestInstantiationService());
			instantiationService.stub(ILogService, new NullLogService());
			stubAgentHost(instantiationService);
			instantiationService.stub(IConfigurationService, new TestConfigurationService({ [ChatConfiguration.ChatViewSessionsOpenChatIn]: openInEditor ? ChatViewSessionsOpenChatIn.EditorArea : ChatViewSessionsOpenChatIn.ChatPanel }));
			instantiationService.stub(IWorkbenchEnvironmentService, upcastPartial<IWorkbenchEnvironmentService>({ isSessionsWindow: false }));
			instantiationService.stub(INotificationService, upcastPartial<INotificationService>({ error: () => undefined }));
			instantiationService.stub(IChatSessionsService, upcastPartial<IChatSessionsService>({
				activateChatSessionItemProvider: async () => undefined,
				canResolveChatSession: async () => true,
			}));
			let opened: { target: unknown; revealIfOpened: boolean | undefined } | undefined;
			instantiationService.stub(IChatWidgetService, upcastPartial<IChatWidgetService>({
				getWidgetBySessionResource: () => existing === 'none' ? undefined : upcastPartial<IChatWidget>({
					viewContext: existing === 'chatView' ? { viewId: 'workbench.panel.chat.view.copilot' } : {},
				}),
				openSession: async (_resource, target, options) => {
					opened = { target, revealIfOpened: options?.revealIfOpened };
					return undefined;
				},
			}));
			await instantiationService.invokeFunction(openSession, session, sideBySide ? { sideBySide } : undefined);
			return opened;
		};

		assert.deepStrictEqual({
			chatView: await open(false, 'none'),
			modifierWithoutSetting: await open(false, 'none', true),
			// No widget: the session is not open, or only as an inactive tab; the editor service looks for that tab.
			noWidget: await open(true, 'none'),
			movedFromChatView: await open(true, 'chatView'),
			revealedEditor: await open(true, 'editor'),
			toTheSide: await open(true, 'editor', true),
		}, {
			chatView: { target: ChatViewPaneTarget, revealIfOpened: true },
			modifierWithoutSetting: { target: ACTIVE_GROUP, revealIfOpened: true },
			noWidget: { target: ACTIVE_GROUP, revealIfOpened: true },
			movedFromChatView: { target: ACTIVE_GROUP, revealIfOpened: false },
			revealedEditor: { target: ACTIVE_GROUP, revealIfOpened: true },
			toTheSide: { target: SIDE_GROUP, revealIfOpened: false },
		});
	});

	test('a list click opens the session in the editor area when chat.viewSessions.openChatIn is editorArea, and reveals a tab that is open, also in a remote window, but not in the Agents window', async () => {
		const resource = URI.parse('test-session://provider/session');
		const session = upcastPartial<IAgentSession>({ resource, providerType: 'test-session', label: 'Session', setRead: () => { } });
		const open = async (openChatIn: string, window: 'local' | 'remote' | 'sessions' = 'local', existing: 'none' | 'editor' = 'none') => {
			const instantiationService = disposables.add(new TestInstantiationService());
			instantiationService.stub(ILogService, new NullLogService());
			stubAgentHost(instantiationService);
			instantiationService.stub(IConfigurationService, new TestConfigurationService({ [ChatConfiguration.ChatViewSessionsOpenChatIn]: openChatIn }));
			instantiationService.stub(IWorkbenchEnvironmentService, upcastPartial<IWorkbenchEnvironmentService>({ remoteAuthority: window === 'remote' ? 'ssh-remote+host' : undefined, isSessionsWindow: window === 'sessions' }));
			instantiationService.stub(INotificationService, upcastPartial<INotificationService>({ error: () => undefined }));
			instantiationService.stub(IChatSessionsService, upcastPartial<IChatSessionsService>({
				activateChatSessionItemProvider: async () => undefined,
				canResolveChatSession: async () => true,
			}));
			let opened: { target: unknown; revealIfOpened: boolean | undefined } | undefined;
			instantiationService.stub(IChatWidgetService, upcastPartial<IChatWidgetService>({
				getWidgetBySessionResource: () => existing === 'none' ? undefined : upcastPartial<IChatWidget>({ viewContext: {} }),
				openSession: async (_resource, target, options) => {
					opened = { target, revealIfOpened: options?.revealIfOpened };
					return undefined;
				},
			}));
			await instantiationService.invokeFunction(openSession, session, undefined);
			return opened;
		};

		assert.deepStrictEqual({
			chatPanel: await open('chatPanel'),
			chatArea: await open('chatArea'),
			editorArea: await open('editorArea'),
			revealed: await open('editorArea', 'local', 'editor'),
			remote: await open('editorArea', 'remote'),
			sessionsWindow: await open('editorArea', 'sessions'),
		}, {
			chatPanel: { target: ChatViewPaneTarget, revealIfOpened: true },
			chatArea: { target: ChatViewPaneTarget, revealIfOpened: true },
			editorArea: { target: ACTIVE_GROUP, revealIfOpened: true },
			revealed: { target: ACTIVE_GROUP, revealIfOpened: true },
			remote: { target: ACTIVE_GROUP, revealIfOpened: true },
			sessionsWindow: { target: ChatViewPaneTarget, revealIfOpened: true },
		});
	});



});

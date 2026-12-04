/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import './media/openInAgents.css';
import { $, addDisposableListener, append, EventType } from '../../../../../base/browser/dom.js';
import { BaseActionViewItem, IBaseActionViewItemOptions } from '../../../../../base/browser/ui/actionbar/actionViewItems.js';
import { IManagedHover } from '../../../../../base/browser/ui/hover/hover.js';
import { getDefaultHoverDelegate } from '../../../../../base/browser/ui/hover/hoverDelegateFactory.js';
import { IAction } from '../../../../../base/common/actions.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Disposable, MutableDisposable } from '../../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { ServicesAccessor } from '../../../../../editor/browser/editorExtensions.js';
import { EditorContextKeys } from '../../../../../editor/common/editorContextKeys.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import { localize, localize2 } from '../../../../../nls.js';
import { IActionViewItemService } from '../../../../../platform/actions/browser/actionViewItemService.js';
import { Action2, MenuId } from '../../../../../platform/actions/common/actions.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IsLinuxContext } from '../../../../../platform/contextkey/common/contextkeys.js';
import { CONTEXT_ACCESSIBILITY_MODE_ENABLED } from '../../../../../platform/accessibility/common/accessibility.js';
import { IHoverService } from '../../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../../platform/keybinding/common/keybinding.js';
import { KeyCode, KeyMod } from '../../../../../base/common/keyCodes.js';
import { KeybindingWeight } from '../../../../../platform/keybinding/common/keybindingsRegistry.js';
import { INativeHostService, IOpenAgentsWindowOptions } from '../../../../../platform/native/common/native.js';
import { IProductService } from '../../../../../platform/product/common/productService.js';
import { registerIcon } from '../../../../../platform/theme/common/iconRegistry.js';
import { Schemas } from '../../../../../base/common/network.js';
import { URI } from '../../../../../base/common/uri.js';
import { isUntitledWorkspace, IWorkspace, IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { EditorAreaFocusContext, IsSessionsWindowContext } from '../../../../common/contextkeys.js';
import { ToggleTitleBarConfigAction } from '../../../../browser/parts/titlebar/titlebarActions.js';
import { IWorkbenchContribution } from '../../../../common/contributions.js';
import { CHAT_CATEGORY } from '../../browser/actions/chatActions.js';
import { ChatViewId, IChatWidget, IChatWidgetService, isIChatResourceViewContext } from '../../browser/chat.js';
import { ChatContextKeys } from '../../common/actions/chatContextKeys.js';
import { isAgentHostTarget, isLocalAgentHostTarget, SessionType } from '../../common/chatSessionsService.js';
import { IChatViewTitleActionContext } from '../../common/actions/chatActions.js';
import { getChatSessionType, isUntitledChatSession } from '../../common/model/chatUri.js';
import { AGENTS_LAUNCHER_COMMAND_ID, AGENTS_LAUNCHER_COMMAND_METADATA, OPEN_WORKSPACE_IN_AGENTS_WINDOW_COMMAND_ID, OPEN_AGENTS_WINDOW_PRECONDITION, OPEN_AGENTS_WINDOW_COMMAND_ID, ChatAgentLocation, ChatConfiguration } from '../../common/constants.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { ITelemetryService } from '../../../../../platform/telemetry/common/telemetry.js';
import { logExperimentTrigger, logSettingExperimentTrigger, logUnconfiguredSettingExperimentTrigger } from '../../../../../platform/telemetry/common/experimentTrigger.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { AgentsWindowOpenSource, IAgentsLauncherOptions, IAgentsWindowWorkspace, isAgentsWindowOpenSource } from '../../../../../platform/window/common/window.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkbenchEnvironmentService } from '../../../../services/environment/common/environmentService.js';
import { EditorResourceAccessor, SideBySideEditor } from '../../../../common/editor.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { AGENTS_WINDOW_SWITCHER_EXPAND_ON_HOVER_TREATMENT, AGENTS_WINDOW_TITLE_BAR_ICONS_SETTING } from '../../../../../platform/chat/common/chatSettings.js';
import { observeAgentsWindowTitleBarIconExposure } from '../../../../../platform/chat/browser/agentsWindowTitleBarIcons.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { IWorkbenchAssignmentService } from '../../../../services/assignment/common/assignmentService.js';
import { serializeChatDraft, UnsupportedChatDraftAttachmentError } from '../../common/attachments/chatDraft.js';
import { isEqual } from '../../../../../base/common/resources.js';
import { isNewConversation } from '../../browser/widget/input/chatInputModelUtils.js';
import { AgentsWindowUsage } from '../../common/agentsWindowUsage.js';
import { registerExperimentTreatments } from '../../../../services/assignment/common/experimentTreatments.js';

const OPEN_WORKSPACE_IN_AGENTS_WINDOW_TITLE = localize2('openWorkspaceInAgentsWindow', "Open in Agents");
const OPEN_WORKSPACE_IN_AGENTS_WINDOW_CHAT_TITLE_COMMAND_ID = 'workbench.action.chat.openWorkspaceInAgentsWindow.chatTitle';
const OPEN_WORKSPACE_IN_AGENTS_WINDOW_TITLE_BAR_COMMAND_ID = 'workbench.action.chat.openWorkspaceInAgentsWindow.titleBar';
const openInAgentsWindowIcon = registerIcon('open-in-agents-window', Codicon.agent, localize('openInAgentsWindowIcon', "Icon for the Open in Agents Window button in the title bar."));

function ensureAgentModeEnabled(configurationService: IConfigurationService): void {
	if (configurationService.getValue<boolean>(ChatConfiguration.AgentEnabled) === false) {
		throw new Error(localize('agentsWindow.agentModeDisabled', "The Agents window is unavailable because agent mode is disabled."));
	}
}

function getInvokingWorkspaceFolder(accessor: ServicesAccessor): URI | undefined {
	return getActiveWorkspaceFolder(accessor.get(IWorkspaceContextService), () => accessor.get(IEditorService));
}

/** The window's only folder, or in a multi-root workspace the folder of the active editor. */
export function getActiveWorkspaceFolder(workspaceContextService: IWorkspaceContextService, editorService: () => IEditorService): URI | undefined {
	const folders = workspaceContextService.getWorkspace().folders;
	if (folders.length <= 1) {
		return folders[0]?.uri;
	}
	const resource = EditorResourceAccessor.getOriginalUri(editorService().activeEditor, { supportSideBySide: SideBySideEditor.PRIMARY });
	return resource ? workspaceContextService.getWorkspaceFolder(resource)?.uri : undefined;
}

/**
 * A remote window's own agent host runs on its remote machine. For a session of that agent host, names the machine
 * so the Agents Window can open the session there, and passes the window's folder, which it opens where it can't.
 */
export function getRemoteSessionHandoff(sessionResource: URI, remoteAuthority: string | undefined, folderUri: URI | undefined): Pick<IOpenAgentsWindowOptions, 'folderUri' | 'revealRemoteAuthority'> | undefined {
	return remoteAuthority && isLocalAgentHostTarget(getChatSessionType(sessionResource)) ? { folderUri: folderUri?.toJSON(), revealRemoteAuthority: remoteAuthority } : undefined;
}

function isChatWidget(widget: IChatWidget | undefined): widget is IChatWidget {
	const viewModel = widget?.viewModel;
	return !!widget && !!viewModel
		&& widget.location === ChatAgentLocation.Chat
		&& !(isIChatResourceViewContext(widget.viewContext) && (widget.viewContext.isQuickChat || widget.viewContext.isInlineChat));
}

function isDraftWidget(widget: IChatWidget | undefined): widget is IChatWidget {
	const viewModel = widget?.viewModel;
	return isChatWidget(widget) && !!viewModel
		&& isNewConversation(viewModel.sessionResource, viewModel.model.hasRequests === false);
}

export function isAgentHostChatWidget(widget: IChatWidget | undefined): widget is IChatWidget {
	const resource = widget?.viewModel?.sessionResource;
	return !!resource && isChatWidget(widget) && isAgentHostTarget(getChatSessionType(resource));
}

function getDraftHandoffOptions(accessor: ServicesAccessor, sessionResource?: URI, forceTransfer = false, inputUri?: URI): Pick<IOpenAgentsWindowOptions, 'draft' | 'folderUriIsDefault'> {
	const widgets = accessor.get(IChatWidgetService);
	const widget = inputUri ? widgets.getWidgetByInputUri(inputUri) : sessionResource ? widgets.getWidgetBySessionResource(sessionResource) : widgets.lastFocusedWidget;
	if (sessionResource && !isEqual(widget?.viewModel?.sessionResource, sessionResource)) {
		return {};
	}
	if (!forceTransfer) {
		// Transferring only changes the outcome for a draft with content.
		if (canHandOffDraft(widget) && (widget.getInput().trim().length > 0 || widget.attachmentModel.attachments.length > 0)) {
			logSettingExperimentTrigger(accessor.get(ITelemetryService), ChatConfiguration.OpenInAgentsWindowTransferDraft);
		}
		if (accessor.get(IConfigurationService).getValue<boolean>(ChatConfiguration.OpenInAgentsWindowTransferDraft) !== true) {
			return {};
		}
	}
	return captureDraftHandoffOptions(accessor, widget);
}

function canHandOffDraft(widget: IChatWidget | undefined): widget is IChatWidget {
	return isDraftWidget(widget) && widget.scopedContextKeyService.contextMatchesRules(ContextKeyExpr.and(OPEN_AGENTS_WINDOW_PRECONDITION, ChatContextKeys.enabled));
}

function captureDraftHandoffOptions(accessor: ServicesAccessor, widget: IChatWidget | undefined): Pick<IOpenAgentsWindowOptions, 'draft' | 'folderUriIsDefault'> {
	if (!canHandOffDraft(widget)) {
		return {};
	}
	try {
		const modelService = accessor.get(IModelService);
		return {
			draft: serializeChatDraft({ inputText: widget.getInput(), attachments: widget.attachmentModel.attachments }, resource => modelService.getModel(resource)),
		};
	} catch (error) {
		if (!(error instanceof UnsupportedChatDraftAttachmentError)) {
			throw error;
		}
		accessor.get(INotificationService).warn(localize('agentsWindow.unsupportedDraftAttachment', "This draft contains context that is only available in this window. Your prompt and attachments have been kept here instead of copied to the Agents Window."));
		return { folderUriIsDefault: true };
	}
}

function isOpenChatSessionInAgentsWindowOptions(value: unknown): value is { readonly agentsWindowOpenSource: AgentsWindowOpenSource; readonly reveal?: 'new'; readonly transferDraft?: boolean } {
	return !!value
		&& typeof value === 'object'
		&& isAgentsWindowOpenSource((value as { readonly agentsWindowOpenSource?: unknown }).agentsWindowOpenSource);
}

export class OpenWorkspaceInAgentsWindowAction extends Action2 {
	constructor() {
		super({
			id: OPEN_WORKSPACE_IN_AGENTS_WINDOW_COMMAND_ID,
			title: OPEN_WORKSPACE_IN_AGENTS_WINDOW_TITLE,
			category: CHAT_CATEGORY,
			precondition: OPEN_AGENTS_WINDOW_PRECONDITION,
			f1: true,
		});
	}

	/**
	 * The window's multi-root workspace, for the Agents window to select with all its folders. Only a local one: the
	 * Agents window can't read the file of a remote window's workspace.
	 * @param remoteAuthority The window's remote authority, if it is a remote window.
	 * @param untitled Whether the workspace's configuration file is an untitled workspace's, which has no file to send.
	 */
	static getMultiRootWorkspace(workspace: IWorkspace, remoteAuthority: string | undefined, untitled: boolean): IAgentsWindowWorkspace | undefined {
		// Only a multi-root workspace has a configuration file
		if (!workspace.configuration || !workspace.folders.length || remoteAuthority || workspace.folders.some(folder => folder.uri.scheme !== Schemas.file)) {
			return undefined;
		}
		const file = workspace.configuration.scheme === Schemas.file && !untitled ? workspace.configuration : undefined;
		return { ...(file ? { file: file.toJSON() } : {}), folders: workspace.folders.map(folder => folder.uri.toJSON()) };
	}

	async run(accessor: ServicesAccessor, options?: { readonly source?: AgentsWindowOpenSource; readonly sessionResource?: URI; readonly inputUri?: URI; readonly reveal?: IOpenAgentsWindowOptions['reveal'] }): Promise<void> {
		ensureAgentModeEnabled(accessor.get(IConfigurationService));
		const draftOptions = options?.reveal === 'new' ? getDraftHandoffOptions(accessor, options.sessionResource, false, options.inputUri) : {};
		const windowWorkspace = accessor.get(IWorkspaceContextService).getWorkspace();
		// Only a workspace with a configuration file is sent, which needs the environment
		const environmentService = windowWorkspace.configuration ? accessor.get(IWorkbenchEnvironmentService) : undefined;
		const workspace = environmentService && windowWorkspace.configuration ? OpenWorkspaceInAgentsWindowAction.getMultiRootWorkspace(windowWorkspace, environmentService.remoteAuthority, isUntitledWorkspace(windowWorkspace.configuration, environmentService)) : undefined;
		await accessor.get(INativeHostService).openAgentsWindow({
			folderUri: getInvokingWorkspaceFolder(accessor) ?? accessor.get(IWorkspaceContextService).getWorkspace().folders[0]?.uri,
			...(workspace ? { workspace } : undefined),
			reveal: options?.reveal,
			source: options?.source ?? AgentsWindowOpenSource.CommandPalette,
			...draftOptions,
		});
	}
}

export class OpenWorkspaceInAgentsWindowChatTitleAction extends Action2 {
	constructor() {
		super({
			id: OPEN_WORKSPACE_IN_AGENTS_WINDOW_CHAT_TITLE_COMMAND_ID,
			title: OPEN_WORKSPACE_IN_AGENTS_WINDOW_TITLE,
			precondition: OPEN_AGENTS_WINDOW_PRECONDITION,
			f1: false,
			menu: {
				id: MenuId.ChatTitleBarMenu,
				group: 'c_sessions',
				order: 1,
				when: OPEN_AGENTS_WINDOW_PRECONDITION,
			},
		});
	}

	async run(accessor: ServicesAccessor, context?: IChatViewTitleActionContext): Promise<void> {
		await accessor.get(ICommandService).executeCommand(OPEN_WORKSPACE_IN_AGENTS_WINDOW_COMMAND_ID, {
			source: AgentsWindowOpenSource.ChatTitleBar,
			...(context?.sessionResource ? { sessionResource: context.sessionResource } : {}),
			...(context?.inputUri ? { inputUri: context.inputUri } : {}),
		});
	}
}

export class OpenWorkspaceInAgentsWindowTitleBarAction extends Action2 {
	constructor() {
		super({
			id: OPEN_WORKSPACE_IN_AGENTS_WINDOW_TITLE_BAR_COMMAND_ID,
			title: OPEN_WORKSPACE_IN_AGENTS_WINDOW_TITLE,
			precondition: OPEN_AGENTS_WINDOW_PRECONDITION,
			f1: false,
			menu: {
				id: MenuId.TitleBarAdjacentCenter,
				order: -1000,
				when: ContextKeyExpr.and(
					OPEN_AGENTS_WINDOW_PRECONDITION,
					ContextKeyExpr.notEquals(`config.${ChatConfiguration.TitleBarOpenInAgentsWindowEnabled}`, false),
				),
			},
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const commandService = accessor.get(ICommandService);
		const sessionResource = getRevealableChatSession(accessor.get(IChatWidgetService));
		if (sessionResource) {
			const configurationService = accessor.get(IConfigurationService);
			logUnconfiguredSettingExperimentTrigger(accessor.get(ITelemetryService), configurationService, ChatConfiguration.TitleBarOpenInAgentsWindowRevealCurrentSession);
			if (configurationService.getValue<boolean>(ChatConfiguration.TitleBarOpenInAgentsWindowRevealCurrentSession) === true) {
				await commandService.executeCommand(OpenChatSessionInAgentsWindowAction.ID, { agentsWindowOpenSource: AgentsWindowOpenSource.TitleBar }, sessionResource);
				return;
			}
		}
		await commandService.executeCommand(OPEN_WORKSPACE_IN_AGENTS_WINDOW_COMMAND_ID, { source: AgentsWindowOpenSource.TitleBar });
	}
}

/**
 * The saved session of the chat the user last worked in, while it is still shown in the Chat view or a chat editor,
 * if the Agents window can show it (the session types of {@link OpenChatSessionInAgentsWindowAction}).
 */
function getRevealableChatSession(chatWidgetService: IChatWidgetService): URI | undefined {
	const widget = chatWidgetService.lastFocusedWidget;
	const resource = widget?.viewModel?.sessionResource;
	if (!resource || !isChatWidget(widget) || !widget.visible || isUntitledChatSession(resource)) {
		return undefined;
	}
	const sessionType = getChatSessionType(resource);
	return sessionType === SessionType.AgentHostCopilot ? resource : undefined;
}

export class ToggleOpenInAgentsWindowTitleBarAction extends ToggleTitleBarConfigAction {
	constructor() {
		super(
			ChatConfiguration.TitleBarOpenInAgentsWindowEnabled,
			localize('toggle.openInAgentsWindow', 'Open in Agents Window'),
			localize('toggle.openInAgentsWindowDescription', "Toggle visibility of the Open in Agents Window button in title bar"),
			6,
			OPEN_AGENTS_WINDOW_PRECONDITION,
		);
	}
}

export class AgentsLauncherAction extends Action2 {
	constructor() {
		super({
			id: AGENTS_LAUNCHER_COMMAND_ID,
			title: localize2('agentsLauncher', "Show Agents Launcher"),
			category: CHAT_CATEGORY,
			precondition: ContextKeyExpr.and(OPEN_AGENTS_WINDOW_PRECONDITION, ChatContextKeys.enabled),
			f1: true,
			metadata: AGENTS_LAUNCHER_COMMAND_METADATA,
		});
	}

	async run(accessor: ServicesAccessor, options?: IAgentsLauncherOptions): Promise<void> {
		ensureAgentModeEnabled(accessor.get(IConfigurationService));
		await accessor.get(INativeHostService).showAgentsLauncher(options);
	}
}

export class OpenAgentsWindowAction extends Action2 {
	constructor() {
		super({
			id: OPEN_AGENTS_WINDOW_COMMAND_ID,
			title: localize2('openAgentsWindow', "Open Agents Window"),
			category: CHAT_CATEGORY,
			precondition: OPEN_AGENTS_WINDOW_PRECONDITION,
			f1: true,
			keybinding: [{
				primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyA,
				weight: KeybindingWeight.WorkbenchContrib,
				// On Linux, Ctrl+Shift+A is Toggle Block Comment, so defer to it in a focused writable editor.
				when: ContextKeyExpr.and(ChatContextKeys.hasCreatedSessionInAgentsWindow, IsSessionsWindowContext.toNegated(), CONTEXT_ACCESSIBILITY_MODE_ENABLED.toNegated(), ContextKeyExpr.or(IsLinuxContext.toNegated(), EditorAreaFocusContext.toNegated(), EditorContextKeys.readOnly)),
				args: { source: AgentsWindowOpenSource.KeyboardShortcut },
			}, {
				// In screen reader mode, Cmd/Ctrl+Shift+A conflicts with many screen reader keybindings,
				// so require an additional Alt modifier.
				primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyMod.Alt | KeyCode.KeyA,
				weight: KeybindingWeight.WorkbenchContrib,
				when: ContextKeyExpr.and(ChatContextKeys.hasCreatedSessionInAgentsWindow, IsSessionsWindowContext.toNegated(), CONTEXT_ACCESSIBILITY_MODE_ENABLED),
				args: { source: AgentsWindowOpenSource.KeyboardShortcut },
			}],
		});
	}

	async run(accessor: ServicesAccessor, args?: IOpenAgentsWindowOptions): Promise<void> {
		ensureAgentModeEnabled(accessor.get(IConfigurationService));
		const nativeHostService = accessor.get(INativeHostService);
		const draftOptions: Pick<IOpenAgentsWindowOptions, 'draft' | 'folderUriIsDefault'> = args?.reveal === 'new' && !args.folderUri && !args.draft ? getDraftHandoffOptions(accessor) : {};
		const invokedFromWindow = !args?.folderUri && (!args?.reveal || args.reveal === 'new');
		const windowWorkspace = invokedFromWindow ? accessor.get(IWorkspaceContextService).getWorkspace() : undefined;
		// Only a workspace with a configuration file is sent, which needs the environment
		const environmentService = windowWorkspace?.configuration ? accessor.get(IWorkbenchEnvironmentService) : undefined;
		const workspace = environmentService && windowWorkspace?.configuration ? OpenWorkspaceInAgentsWindowAction.getMultiRootWorkspace(windowWorkspace, environmentService.remoteAuthority, isUntitledWorkspace(windowWorkspace.configuration, environmentService)) : undefined;
		// Where workspaces are off, the Agents window selects this folder: the active editor's, else the workspace's first.
		const folderUri = invokedFromWindow
			? getInvokingWorkspaceFolder(accessor) ?? (draftOptions.draft || workspace ? accessor.get(IWorkspaceContextService).getWorkspace().folders[0]?.uri : undefined)
			: undefined;
		await nativeHostService.openAgentsWindow({
			...args,
			...(folderUri ? { folderUri, folderUriIsDefault: !draftOptions.draft } : undefined),
			...(workspace ? { workspace } : undefined),
			...draftOptions,
			source: args?.source ?? AgentsWindowOpenSource.CommandPalette,
		});
	}
}

/**
 * Opens the current chat session inside the Agents window. Shown in the Chat
 * view's title menu only when its chat is a first-party agent-host session
 * (Copilot CLI today) since those are the session types the Agents window can
 * render directly. The session type context key is scoped to the Chat view, so
 * window-level menus such as the title-bar Chat menu cannot show this action.
 */
export class OpenChatSessionInAgentsWindowAction extends Action2 {

	static readonly ID = 'workbench.action.chat.openSessionInAgentsWindow';

	constructor() {
		super({
			id: OpenChatSessionInAgentsWindowAction.ID,
			title: localize2('openSessionInAgentsWindow', "Open in Agents Window"),
			category: CHAT_CATEGORY,
			precondition: OPEN_AGENTS_WINDOW_PRECONDITION,
			f1: false,
			menu: [{
				id: MenuId.ViewTitle,
				group: '1_open',
				order: 1,
				when: ContextKeyExpr.and(
					ContextKeyExpr.equals('view', ChatViewId),
					OPEN_AGENTS_WINDOW_PRECONDITION,
					ChatContextKeys.chatSessionType.isEqualTo(SessionType.AgentHostCopilot),
				),
			}],
		});
	}

	async run(accessor: ServicesAccessor, ...rest: unknown[]): Promise<void> {
		ensureAgentModeEnabled(accessor.get(IConfigurationService));
		const chatWidgetService = accessor.get(IChatWidgetService);
		const nativeHostService = accessor.get(INativeHostService);
		const workspaceContextService = accessor.get(IWorkspaceContextService);

		const commandOptions = isOpenChatSessionInAgentsWindowOptions(rest[0]) ? rest[0] : undefined;
		const source = commandOptions?.agentsWindowOpenSource ?? AgentsWindowOpenSource.ChatViewTitle;
		const args = commandOptions ? rest.slice(1) : rest;
		let sessionResource: URI | undefined;
		let inputUri: URI | undefined;
		const arg = args[0];
		if (URI.isUri(arg)) {
			sessionResource = arg;
		} else if (arg && typeof arg === 'object') {
			const ctx = arg as IChatViewTitleActionContext;
			if (URI.isUri(ctx.sessionResource)) {
				sessionResource = ctx.sessionResource;
			}
			if (URI.isUri(ctx.inputUri)) {
				inputUri = ctx.inputUri;
			}
		}
		if (!sessionResource) {
			const widget = inputUri ? chatWidgetService.getWidgetByInputUri(inputUri) : chatWidgetService.lastFocusedWidget;
			sessionResource = widget?.viewModel?.sessionResource;
			inputUri ??= widget?.inputPart?.inputUri;
		}

		// A persisted session carries its own workspace; otherwise retain the folder for a cold open or explicit new-session reveal.
		const draftOptions = commandOptions?.reveal === 'new' ? getDraftHandoffOptions(accessor, sessionResource, commandOptions.transferDraft === true, inputUri) : {};
		const hasRealSession = sessionResource && !isUntitledChatSession(sessionResource) && commandOptions?.reveal !== 'new';
		const folderUri = getInvokingWorkspaceFolder(accessor) ?? workspaceContextService.getWorkspace().folders[0]?.uri;
		const remote = sessionResource && hasRealSession ? getRemoteSessionHandoff(sessionResource, accessor.get(IWorkbenchEnvironmentService).remoteAuthority, folderUri) : undefined;
		const windowWorkspace = !hasRealSession ? workspaceContextService.getWorkspace() : undefined;
		// Only a workspace with a configuration file is sent, which needs the environment
		const environmentService = windowWorkspace?.configuration ? accessor.get(IWorkbenchEnvironmentService) : undefined;
		const workspace = environmentService && windowWorkspace?.configuration ? OpenWorkspaceInAgentsWindowAction.getMultiRootWorkspace(windowWorkspace, environmentService.remoteAuthority, isUntitledWorkspace(windowWorkspace.configuration, environmentService)) : undefined;
		await nativeHostService.openAgentsWindow({
			folderUri: remote ? remote.folderUri : !hasRealSession && (draftOptions.draft || folderUri?.scheme === Schemas.file) ? folderUri?.toJSON() : undefined,
			...(workspace ? { workspace } : undefined),
			reveal: hasRealSession ? sessionResource?.toJSON() : commandOptions?.reveal,
			revealRemoteAuthority: remote?.revealRemoteAuthority,
			source,
			...draftOptions,
		});
	}
}

/**
 * Renders the "Open in Agents" titlebar entry as an icon-only button that may
 * expand on hover, and always expands on keyboard focus.
 */
class OpenWorkspaceInAgentsTitleBarWidget extends BaseActionViewItem {

	private static readonly LABEL_TREATMENT = 'chatOpenInAgentsTitleBarLabel';
	private static readonly EXPAND_ON_HOVER_TREATMENT = 'chatOpenInAgentsTitleBarExpandOnHover';
	private readonly treatments = this._register(new MutableDisposable());
	private readonly usage: AgentsWindowUsage;
	private labelElement: HTMLElement | undefined;
	private hover: IManagedHover | undefined;
	private treatmentLabel: string | undefined;
	private treatmentsResolved = false;
	private expansionTreatmentResolved = false;
	private sharedExpansionTreatmentResolved = false;
	private expansionTreatment: boolean | undefined;
	private sharedExpansionTreatment: boolean | undefined;
	private isHovered = false;

	constructor(
		action: IAction,
		options: IBaseActionViewItemOptions | undefined,
		@IHoverService private readonly hoverService: IHoverService,
		@IKeybindingService private readonly keybindingService: IKeybindingService,
		@IStorageService storageService: IStorageService,
		@IWorkbenchAssignmentService private readonly assignmentService: IWorkbenchAssignmentService,
		@ILogService private readonly logService: ILogService,
		@ITelemetryService private readonly telemetryService: ITelemetryService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
	) {
		super(undefined, action, options);
		this.usage = new AgentsWindowUsage(storageService);
		this._register(this.usage.onDidChangeCreatedSessionCount(this._store)(() => {
			if (!this.isEligible) {
				this.treatments.clear();
			}
			this.updateLabel();
		}));
		this._register(configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(AGENTS_WINDOW_TITLE_BAR_ICONS_SETTING)) {
				this.updateIcon();
			}
		}));
	}

	private get isEligible(): boolean {
		return this.usage.createdSessionCount === 0;
	}

	override render(container: HTMLElement): void {
		super.render(container);

		container.classList.add('open-in-agents-titlebar-widget', 'expand-on-hover');
		container.setAttribute('role', 'button');
		this._register(addDisposableListener(container, EventType.MOUSE_ENTER, () => {
			this.isHovered = true;
			this.logExpansionExperimentTrigger();
		}));
		this._register(addDisposableListener(container, EventType.MOUSE_LEAVE, () => {
			this.isHovered = false;
		}));
		this._register(registerExperimentTreatments<boolean>(
			[OpenWorkspaceInAgentsTitleBarWidget.EXPAND_ON_HOVER_TREATMENT],
			'OpenWorkspaceInAgentsTitleBarWidget',
			([expandOnHover]) => {
				this.expansionTreatmentResolved = true;
				this.expansionTreatment = expandOnHover;
				this.updateHoverExpansion();
			},
			this.assignmentService,
			this.logService,
			value => typeof value === 'boolean',
		));
		this._register(registerExperimentTreatments<boolean>(
			[AGENTS_WINDOW_SWITCHER_EXPAND_ON_HOVER_TREATMENT],
			'OpenWorkspaceInAgentsTitleBarWidget',
			([expandOnHover]) => {
				this.sharedExpansionTreatment = expandOnHover;
				this.sharedExpansionTreatmentResolved = true;
				this.updateHoverExpansion();
			},
			this.assignmentService,
			this.logService,
			value => typeof value === 'boolean',
		));

		this.hover = this._register(this.hoverService.setupManagedHover(getDefaultHoverDelegate('element'), container, ''));

		this.iconElement = append(container, $('span.open-in-agents-titlebar-widget-icon'));
		this.updateIcon();
		this._register(observeAgentsWindowTitleBarIconExposure(this.iconElement, this.configurationService, this.telemetryService));
		this.iconElement.setAttribute('aria-hidden', 'true');

		this.labelElement = append(container, $('span.open-in-agents-titlebar-widget-label'));
		this.updateLabel();
		if (this.isEligible) {
			this.treatments.value = registerExperimentTreatments(
				[OpenWorkspaceInAgentsTitleBarWidget.LABEL_TREATMENT],
				'OpenWorkspaceInAgentsTitleBarWidget',
				([label]) => {
					this.treatmentLabel = label;
					this.treatmentsResolved = true;
					this.updateLabel();
				},
				this.assignmentService,
				this.logService,
			);
		}
	}

	private iconElement: HTMLElement | undefined;

	private updateIcon(): void {
		if (!this.iconElement) {
			return;
		}
		const useCodicons = this.configurationService.getValue<boolean>(AGENTS_WINDOW_TITLE_BAR_ICONS_SETTING) === true;
		this.element?.classList.toggle('codicon-icons', useCodicons);
		const classNames = ThemeIcon.asClassNameArray(openInAgentsWindowIcon);
		if (useCodicons) {
			this.iconElement.classList.add(...classNames);
		} else {
			this.iconElement.classList.remove(...classNames);
		}
	}

	private updateHoverExpansion(): void {
		this.logExpansionExperimentTrigger();
		if (this.sharedExpansionTreatmentResolved) {
			this.element?.classList.toggle('expand-on-hover', this.sharedExpansionTreatment ?? this.expansionTreatment ?? true);
		}
	}

	private logExpansionExperimentTrigger(): void {
		if (!this.isHovered || !this.sharedExpansionTreatmentResolved) {
			return;
		}
		if (this.expansionTreatmentResolved && this.sharedExpansionTreatment === undefined) {
			logExperimentTrigger(this.telemetryService, OpenWorkspaceInAgentsTitleBarWidget.EXPAND_ON_HOVER_TREATMENT);
		}
		logExperimentTrigger(this.telemetryService, AGENTS_WINDOW_SWITCHER_EXPAND_ON_HOVER_TREATMENT);
	}

	protected override updateLabel(): void {
		if (!this.element || !this.labelElement) {
			return;
		}
		const eligible = this.isEligible;
		if (eligible && this.treatmentsResolved) {
			logExperimentTrigger(this.telemetryService, OpenWorkspaceInAgentsTitleBarWidget.LABEL_TREATMENT);
		}
		const treatmentLabel = eligible ? this.treatmentLabel : undefined;
		this.labelElement.textContent = treatmentLabel ?? this.action.label;
		const hoverText = this.keybindingService.appendKeybinding(treatmentLabel ?? localize('openInAgentsHover', "Open in Agents Window"), OPEN_AGENTS_WINDOW_COMMAND_ID);
		this.element.setAttribute('aria-label', hoverText);
		this.hover?.update(hoverText);
	}
}

export class OpenWorkspaceInAgentsContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.openWorkspaceInAgents.desktop';

	constructor(
		@IActionViewItemService actionViewItemService: IActionViewItemService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IProductService productService: IProductService,
		@IStorageService storageService: IStorageService,
	) {
		super();
		const usage = new AgentsWindowUsage(storageService);
		const hasCreatedSession = ChatContextKeys.hasCreatedSessionInAgentsWindow.bindTo(contextKeyService);
		const updateHasCreatedSession = () => hasCreatedSession.set(usage.createdSessionCount > 0);
		updateHasCreatedSession();
		this._register(usage.onDidChangeCreatedSessionCount(this._store)(updateHasCreatedSession));

		this._register(actionViewItemService.register(MenuId.TitleBarAdjacentCenter, OPEN_WORKSPACE_IN_AGENTS_WINDOW_TITLE_BAR_COMMAND_ID, (action, options) => {
			return instantiationService.createInstance(OpenWorkspaceInAgentsTitleBarWidget, action, options);
		}, undefined));
	}
}

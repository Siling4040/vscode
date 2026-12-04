/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { decodeBase64 } from '../../../../base/common/buffer.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { isWeb } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IURLHandler, IURLService } from '../../../../platform/url/common/url.js';
import { IChatEntitlementService } from '../../../services/chat/common/chatEntitlementService.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { AICustomizationManagementCommands } from '../common/aiCustomizationWorkspaceService.js';
import { SessionType } from '../common/chatSessionsService.js';
import { ChatConfiguration } from '../common/constants.js';
import { IPluginInstallService } from '../common/plugins/pluginInstallService.js';
import { IMarketplaceReference, MarketplaceReferenceKind, parseMarketplaceReferences, parseProviderMarketplaceReference, readConfiguredMarketplaces } from '../common/plugins/marketplaceReference.js';

/** Handles external marketplace and plugin installation links after explicit owner selection and consent. */
export class PluginUrlHandler extends Disposable implements IWorkbenchContribution, IURLHandler {

	static readonly ID = 'workbench.contrib.pluginUrlHandler';

	constructor(
		@IURLService urlService: IURLService,
		@IPluginInstallService private readonly pluginInstallService: IPluginInstallService,
		@IDialogService private readonly dialogService: IDialogService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IChatEntitlementService private readonly entitlementService: IChatEntitlementService,
		@ICommandService private readonly commandService: ICommandService,
		@IHostService private readonly hostService: IHostService,
		@ILogService private readonly logService: ILogService,
		@INotificationService private readonly notificationService: INotificationService,
		@IWorkbenchEnvironmentService private readonly environmentService: IWorkbenchEnvironmentService,
	) {
		super();
		this._register(urlService.registerHandler(this));
	}

	async handleURL(uri: URI): Promise<boolean> {
		if (uri.authority !== 'chat-plugin' || (uri.path !== '/install' && uri.path !== '/add-marketplace')) {
			return false;
		}

		try {
			this.ensureLinksEnabled();

			const params = new URLSearchParams(uri.query);
			const sourceKey = uri.path === '/install' ? 'source' : 'ref';
			const source = params.get(sourceKey);
			const ref = source && this.parseReference(source);
			if (!ref || params.getAll(sourceKey).length !== 1 || ref.kind === MarketplaceReferenceKind.LocalFileUri) {
				throw new Error(localize('invalidPluginLinkSource', "The plugin link must specify a valid remote marketplace source."));
			}
			const pluginName = uri.path === '/install' ? params.get('plugin') : undefined;
			if (uri.path === '/install' && (!pluginName || params.getAll('plugin').length !== 1 || /[@\u0000-\u001f\u007f]/.test(pluginName))) {
				throw new Error(localize('invalidPluginLinkName', "The plugin link must specify a plugin name."));
			}
			const hint = params.get('harness');
			if (params.getAll('harness').length > 1 || (hint !== null && hint !== 'vscode')) {
				throw new Error(localize('invalidPluginLinkHarness', "The plugin link must specify at most one harness: 'vscode'."));
			}
			if (isWeb || this.environmentService.remoteAuthority) {
				throw new Error(localize('pluginLinkLocalWindowRequired', "Open this plugin link in a local VS Code desktop window. Plugin links do not install into a remote workspace or web environment."));
			}

			await this.hostService.focus(mainWindow);
			const owner = localize('vscodePluginLinkOwner', "VS Code's shared plugin installation on this machine");
			const { confirmed } = await this.dialogService.confirm({
				type: 'warning',
				message: pluginName
					? localize('confirmInstallPluginFromSource', "Install Plugin '{1}' from '{0}'?", ref.displayLabel, pluginName)
					: localize('confirmAddMarketplace', "Add Plugin Marketplace '{0}'?", ref.displayLabel),
				detail: pluginName
					? localize('confirmPluginLinkDetail', "An external application wants to install a plugin from this source into {0}. Plugins can run code on your machine. Continue only if you initiated this request and trust this source. This does not trust or run code from your workspace.\n\nSource: {1}", owner, ref.rawValue)
					: localize('confirmMarketplaceLinkDetail', "An external application wants to add this plugin marketplace to {0}. Continue only if you initiated this request and trust this source.\n\nSource: {1}", owner, ref.rawValue),
				primaryButton: pluginName
					? localize('installPluginButton', "&&Install")
					: localize('addMarketplaceButton', "&&Add Marketplace"),
				custom: { icon: Codicon.shield },
			});
			if (!confirmed) {
				return true;
			}
			this.ensureLinksEnabled();

			if (!await this.installForVSCode(ref, pluginName ?? undefined)) {
				return true;
			}

			await this.commandService.executeCommand(AICustomizationManagementCommands.OpenEditor, {
				showDiscover: true,
				sessionType: SessionType.Local,
				searchQuery: pluginName ?? '',
			});
		} catch (error) {
			if (!isCancellationError(error)) {
				this.logService.error('[PluginUrlHandler] Failed to handle plugin link', error);
				this.notificationService.error(localize('pluginLinkFailed', "Unable to complete the plugin link: {0}", error instanceof Error ? error.message : String(error)));
			}
		}
		return true;
	}

	private ensureLinksEnabled(): void {
		if (this.entitlementService.sentiment.hidden || this.entitlementService.sentiment.disabledInWorkspace ||
			this.configurationService.getValue<boolean>(ChatConfiguration.PluginsEnabled) !== true) {
			throw new Error(localize('pluginLinksDisabled', "Plugin links are unavailable because chat or plugins are disabled."));
		}
	}

	private async installForVSCode(ref: IMarketplaceReference, pluginName: string | undefined): Promise<boolean> {
		if (pluginName) {
			const result = await this.pluginInstallService.installPluginFromSource(ref.rawValue, { plugin: pluginName });
			if (!result.success) {
				if (result.message) {
					throw new Error(result.message);
				}
				return false;
			}
		} else {
			if (!await this.pluginInstallService.ensureMarketplaceTrusted(ref)) {
				return false;
			}
			const { userValues, effectiveValues } = readConfiguredMarketplaces(this.configurationService);
			if (!parseMarketplaceReferences(effectiveValues).some(existing => existing.canonicalId === ref.canonicalId)) {
				await this.configurationService.updateValue(ChatConfiguration.PluginMarketplaces, [...userValues, ref.rawValue], ConfigurationTarget.USER);
			}
		}
		return true;
	}

	private parseReference(raw: string) {
		let decoded: string | undefined;
		try {
			decoded = decodeBase64(raw).toString();
		} catch {
			// Marketplace references also support plain-text owner/repo and Git URLs.
		}
		return (decoded && parseProviderMarketplaceReference(decoded)) || parseProviderMarketplaceReference(raw);
	}
}

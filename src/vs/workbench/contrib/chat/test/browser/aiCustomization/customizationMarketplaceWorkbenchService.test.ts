/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as sinon from 'sinon';
import { DeferredPromise, timeout } from '../../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../../base/common/cancellation.js';
import { CancellationError, isCancellationError } from '../../../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../../../base/common/event.js';
import { toDisposable } from '../../../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../../../base/common/observable.js';
import { URI } from '../../../../../../base/common/uri.js';
import { mock } from '../../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../../base/test/common/utils.js';
import { IPlatformCustomizationMarketplaceService } from '../../../../../../platform/customizationMarketplace/common/platformCustomizationMarketplaceService.js';
import { IConfigurationChangeEvent, IConfigurationService } from '../../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../../platform/configuration/test/common/testConfigurationService.js';
import { CustomizationMarketplaceConfiguration, CustomizationMarketplaceSources } from '../../../../../../platform/customizationMarketplace/common/customizationMarketplaceSources.js';
import { CustomizationMarketplaceMediaType, CustomizationMarketplaceQueryProgressCallback, CustomizationMarketplaceRecoveryGroup, ICustomizationMarketplaceEntry, ICustomizationMarketplaceQuery, ICustomizationMarketplaceService, ICustomizationMarketplaceSourcePage, ICustomizationMarketplaceSourceQuery } from '../../../../../../platform/customizationMarketplace/common/customizationMarketplaceService.js';
import { IMarketplaceReference, IPluginMarketplacePage, IPluginMarketplaceQuery, IPluginMarketplaceService, MarketplaceType, parseMarketplaceReference, PluginSourceKind } from '../../../common/plugins/pluginMarketplaceService.js';
import { ChatConfiguration } from '../../../common/constants.js';
import { ICustomizationHarnessService, ICustomizationMarketplaceInfo, ICustomizationMarketplaceManagementProvider, ICustomizationMarketplaceSearchProvider, IHarnessDescriptor } from '../../../common/customizationHarnessService.js';
import { TestInstantiationService } from '../../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { IDefaultAccountService } from '../../../../../../platform/defaultAccount/common/defaultAccount.js';
import { AuthenticationSessionsChangeEvent, IAuthenticationService } from '../../../../../services/authentication/common/authentication.js';
import { CustomizationMarketplaceWorkbenchService, getProviderMarketplaceSourceId } from '../../../browser/aiCustomization/customizationMarketplaceWorkbenchService.js';
import { getPluginCustomizationMarketplaceSourceId } from '../../../browser/aiCustomization/pluginCustomizationMarketplaceProvider.js';
import { TestDataTelemetryService } from '../../../../../../platform/telemetry/test/common/testTelemetryService.js';

suite('CustomizationMarketplaceWorkbenchService', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();


	function createConfiguration(enabledIds: readonly string[]) {
		const configuration = new TestConfigurationService({
			[ChatConfiguration.PluginsEnabled]: true,
			[CustomizationMarketplaceConfiguration.MarketplaceEnabled]: true,
			[CustomizationMarketplaceConfiguration.AgentFinderPublicFeedEnabled]: enabledIds.includes(CustomizationMarketplaceSources.AgentFinderPublicFeed.id),
		});
		store.add(configuration.onDidChangeConfigurationEmitter);
		return configuration;
	}


	async function setEnabled(configuration: TestConfigurationService, setting: string, enabled: boolean): Promise<void> {
		await configuration.setUserConfiguration(setting, enabled);
		configuration.onDidChangeConfigurationEmitter.fire(new class extends mock<IConfigurationChangeEvent>() {
			override affectsConfiguration(section: string): boolean { return section === setting; }
		}());
	}

	function registerHarnessServices(
		instantiationService: TestInstantiationService,
		marketplaceSearchProvider?: ICustomizationMarketplaceSearchProvider,
	): void {
		const harness = { id: 'local', label: 'Local', icon: { id: 'vm' }, marketplaceSearchProvider } satisfies IHarnessDescriptor;
		instantiationService.stub(ICustomizationHarnessService, new class extends mock<ICustomizationHarnessService>() {
			override readonly activeHarness = observableValue(this, harness.id);
			override readonly activeSessionResource = observableValue(this, URI.parse('vscode-chat-session://local/session'));
			override readonly availableHarnesses = observableValue(this, [harness]);
			override getActiveDescriptor() { return harness; }
			override getDescriptorForSession() { return harness; }
		}());
		instantiationService.stub(IDefaultAccountService, new class extends mock<IDefaultAccountService>() {
			override readonly onDidChangeDefaultAccount = Event.None;
		}());
		instantiationService.stub(IAuthenticationService, new class extends mock<IAuthenticationService>() {
			override readonly onDidChangeSessions = Event.None;
		}());
	}

	function createService(
		configuration: TestConfigurationService,
		platformService: ICustomizationMarketplaceService,
		marketplaceSearchProvider?: ICustomizationMarketplaceSearchProvider,
		marketplaceManagementProvider?: ICustomizationMarketplaceManagementProvider,
		pluginMarketplaceReferences: readonly IMarketplaceReference[] = [],
		marketplacePolicy: { active: boolean; onDidChange: Event<void> } = { active: false, onDidChange: Event.None },
		telemetryService = new TestDataTelemetryService(),
		defaultAccountService: IDefaultAccountService = new class extends mock<IDefaultAccountService>() {
			override readonly onDidChangeDefaultAccount = Event.None;
		}(),
		authenticationService: IAuthenticationService = new class extends mock<IAuthenticationService>() {
			override readonly onDidChangeSessions = Event.None;
		}(),
		activeSessionResource = observableValue<URI>('activeSessionResource', URI.parse('vscode-chat-session://local/session')),
	): CustomizationMarketplaceWorkbenchService {
		const platformSources = platformService.allSources ?? platformService.sources ?? [CustomizationMarketplaceSources.AgentFinderPublicFeed];
		const normalizedPlatformService = new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = platformSources;
			override readonly allSources = platformSources;
			override query(options: ICustomizationMarketplaceQuery, token: CancellationToken) {
				return platformService.query(options, token);
			}
		}();
		const pluginMarketplaceService = new class extends mock<IPluginMarketplaceService>() {
			override readonly onDidChangeMarketplaces = marketplacePolicy.onDidChange;
			override isStrictMarketplacePolicyActive() { return marketplacePolicy.active; }
			override getMarketplaceReferences() { return pluginMarketplaceReferences; }
		}();
		const harness = { id: 'local', label: 'Local', icon: { id: 'vm' }, marketplaceSearchProvider, marketplaceManagementProvider } satisfies IHarnessDescriptor;
		const harnessService = new class extends mock<ICustomizationHarnessService>() {
			override readonly activeHarness = observableValue(this, harness.id);
			override readonly activeSessionResource = activeSessionResource;
			override readonly availableHarnesses = observableValue(this, [harness]);
			override getActiveDescriptor() { return harness; }
			override getDescriptorForSession() { return harness; }
		}();
		return store.add(new CustomizationMarketplaceWorkbenchService(
			configuration,
			normalizedPlatformService,
			pluginMarketplaceService,
			harnessService,
			store.add(new TestInstantiationService()),
			defaultAccountService,
			authenticationService,
			telemetryService,
		));
	}

	test('Local omits the GitHub Feed while keeping existing platform registries', async () => {
		const configuration = new TestConfigurationService({
			[CustomizationMarketplaceConfiguration.MarketplaceEnabled]: true,
			[CustomizationMarketplaceConfiguration.AgentFinderPublicFeedEnabled]: true,
		});
		store.add(configuration.onDidChangeConfigurationEmitter);
		const platformRequests: ICustomizationMarketplaceQuery[] = [];
		const platformService = new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [CustomizationMarketplaceSources.McpGallery];
			override readonly allSources = this.sources;
			override async query(options: ICustomizationMarketplaceQuery) {
				platformRequests.push(options);
				return {
					items: [{
						sourceId: CustomizationMarketplaceSources.McpGallery.id,
						identifier: 'registry-server',
						displayName: 'Registry Server',
						description: '',
						mediaType: CustomizationMarketplaceMediaType.McpServer,
						tags: [],
						capabilities: [],
						representativeQueries: [],
					}],
				};
			}
		}();
		const service = createService(configuration, platformService);
		await assert.rejects(service.query({ sourceIds: [CustomizationMarketplaceSources.AgentFinderPublicFeed.id] }, CancellationToken.None), isCancellationError);
		const page = await service.query({}, CancellationToken.None);

		assert.deepStrictEqual({
			sources: service.sources.map(source => source.id),
			items: page.items.map(item => item.sourceId),
			platformRequests,
		}, {
			sources: [CustomizationMarketplaceSources.McpGallery.id],
			items: [CustomizationMarketplaceSources.McpGallery.id],
			platformRequests: [{ query: '', mediaType: undefined, pageSize: 30, cursor: undefined, sourceIds: [CustomizationMarketplaceSources.McpGallery.id] }],
		});
	});

	test('reports when each Browse source settles from the start of the query', async () => {
		const clock = sinon.useFakeTimers({ now: 1_000 });
		store.add(toDisposable(() => clock.restore()));
		const configuration = createConfiguration([]);
		const telemetryService = new TestDataTelemetryService();
		const sourceId = CustomizationMarketplaceSources.McpGallery.id;
		const platformService = new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [CustomizationMarketplaceSources.McpGallery];
			override readonly allSources = this.sources;
			override async query(_options: ICustomizationMarketplaceQuery, _token: CancellationToken, onProgress?: CustomizationMarketplaceQueryProgressCallback) {
				clock.tick(75);
				onProgress?.({
					page: { items: [] },
					completedSourceIds: [sourceId],
					cachedSourceIds: [],
					totalSourceCount: 1,
				});
				return { items: [] };
			}
		}();
		const service = createService(
			configuration,
			platformService,
			undefined,
			undefined,
			[],
			{ active: false, onDidChange: Event.None },
			telemetryService,
		);

		await service.query({}, CancellationToken.None, () => { });

		assert.deepStrictEqual(
			telemetryService.events
				.filter(event => event.name === 'chatCustomizationMarketplace.browseSourceLoaded')
				.map(event => ({ name: event.name, ...event.data })),
			[{
				name: 'chatCustomizationMarketplace.browseSourceLoaded',
				sourceCategory: 'mcpGallery',
				outcome: 'success',
				cacheStatus: 'miss',
				timeToSourceSettledMs: 75,
			}],
		);
	});

	test('projects provider-managed marketplaces as discover sources', async () => {
		const configuration = createConfiguration([]);
		const providerChanges = store.add(new Emitter<void>());
		let listCalls = 0;
		const marketplace = {
			name: 'vscode-team-kit',
			source: 'GitHub: microsoft/vscode-team-kit',
			isDefault: false,
			managed: false,
			available: true,
		};
		const unavailableMarketplace = {
			name: 'unavailable-kit',
			source: 'GitHub: microsoft/unavailable-kit',
			isDefault: false,
			managed: false,
			available: false,
		};
		const queries: ICustomizationMarketplaceSourceQuery[] = [];
		const provider: ICustomizationMarketplaceManagementProvider = {
			onDidChange: Event.None,
			onDidChangeMarketplaces: providerChanges.event,
			list: async () => {
				listCalls++;
				return [marketplace, unavailableMarketplace];
			},
			add: async () => marketplace,
			queryMarketplace: async (_session, _marketplace, options) => {
				queries.push(options);
				return {
					items: [{
						identifier: 'team-kit-plugin',
						displayName: 'Team Kit Plugin',
						description: 'Team workflows',
						mediaType: CustomizationMarketplaceMediaType.CopilotPlugin,
						tags: [],
						capabilities: [],
						representativeQueries: [],
					}],
					total: 1,
				};
			},
			remove: async () => ({ removed: true }),
			refresh: async () => [],
		};
		const platformService = new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [];
			override readonly allSources = [];
			override async query() { return { items: [], total: 0 }; }
		}();
		const service = createService(
			configuration,
			platformService,
			undefined,
			provider,
			[parseMarketplaceReference('local/ignored-marketplace')!],
		);
		await Event.toPromise(service.onDidChangeSources);
		const sourceId = getProviderMarketplaceSourceId(marketplace.name);
		const unavailableSourceId = getProviderMarketplaceSourceId(unavailableMarketplace.name);
		const allSources = service.allSources.map(source => [source.id, source.displayName]);
		const enabledSources = service.sources.map(source => [source.id, source.displayName]);
		await assert.rejects(service.query({ sourceIds: [unavailableSourceId] }, CancellationToken.None), isCancellationError);
		const page = await service.query({ sourceIds: [sourceId] }, CancellationToken.None);
		const contentChanged = Event.toPromise(service.onDidChangeSources);
		providerChanges.fire();
		await contentChanged;
		await setEnabled(configuration, ChatConfiguration.PluginsEnabled, false);

		assert.deepStrictEqual({
			allSources,
			enabledSources,
			disabledSources: service.sources.map(source => [source.id, source.displayName]),
			items: page.items.map(item => [item.sourceId, item.displayName]),
			queries,
			listCalls,
		}, {
			allSources: [
				[CustomizationMarketplaceSources.AgentFinderPublicFeed.id, CustomizationMarketplaceSources.AgentFinderPublicFeed.displayName],
				[unavailableSourceId, 'unavailable-kit'],
				[sourceId, 'vscode-team-kit'],
			],
			enabledSources: [
				[sourceId, 'vscode-team-kit'],
			],
			disabledSources: [
			],
			items: [[sourceId, 'Team Kit Plugin']],
			queries: [{ query: '', mediaType: undefined, pageSize: 30, cursor: undefined }],
			listCalls: 2,
		});
	});

	test('filters provider Awesome Copilot sources and results when toggling the feed', async () => {
		const configuration = createConfiguration([]);
		const marketplaces = ['awesome-copilot', 'team-plugins'].map(name => ({
			name, source: `GitHub: github/${name}`, isDefault: name === 'awesome-copilot', managed: false, available: true,
		}));
		const provider: ICustomizationMarketplaceManagementProvider = {
			onDidChange: Event.None,
			onDidChangeMarketplaces: Event.None,
			list: async () => marketplaces,
			add: async () => { throw new Error('Unexpected add'); },
			queryMarketplace: async (_session, marketplace) => ({
				items: [{
					identifier: marketplace.name, displayName: marketplace.name, description: '',
					mediaType: CustomizationMarketplaceMediaType.CopilotPlugin,
					tags: [], capabilities: [], representativeQueries: [],
				}],
				total: 1,
			}),
			remove: async () => ({ removed: true }),
			refresh: async () => [],
		};
		const service = createService(configuration,
			new class extends mock<ICustomizationMarketplaceService>() {
				override readonly sources = [];
				override async query() { return { items: [], total: 0 }; }
			}(),
			{ query: async () => ({ items: [], total: 0 }) },
			provider,
		);
		await Event.toPromise(service.onDidChangeSources);
		const actual = [];
		for (const enabled of [false, true, false]) {
			await setEnabled(configuration, CustomizationMarketplaceConfiguration.AgentFinderPublicFeedEnabled, enabled);
			actual.push({
				sources: service.sources.filter(source => source.id.startsWith('providerPluginMarketplace.')).map(source => source.displayName),
				results: (await service.query({ query: 'plugin' }, CancellationToken.None)).items.map(item => item.displayName).sort(),
			});
		}
		assert.deepStrictEqual(actual, [
			{ sources: ['awesome-copilot', 'team-plugins'], results: ['awesome-copilot', 'team-plugins'] },
			{ sources: ['team-plugins'], results: ['team-plugins'] },
			{ sources: ['awesome-copilot', 'team-plugins'], results: ['awesome-copilot', 'team-plugins'] },
		]);
	});

	test('provider customization activity signals source changes only when the marketplace list changes', async () => {
		const configuration = createConfiguration([]);
		const providerChanges = store.add(new Emitter<void>());
		const marketplaceChanges = store.add(new Emitter<void>());
		let marketplaces = [{ name: 'vscode-team-kit', source: 'GitHub: microsoft/vscode-team-kit', isDefault: false, managed: false, available: true }];
		let listCalls = 0;
		const provider: ICustomizationMarketplaceManagementProvider = {
			onDidChange: providerChanges.event,
			onDidChangeMarketplaces: marketplaceChanges.event,
			list: async () => {
				listCalls++;
				return marketplaces;
			},
			add: async () => marketplaces[0],
			queryMarketplace: async () => ({ items: [], total: 0 }),
			remove: async () => ({ removed: true }),
			refresh: async () => [],
		};
		const platformService = new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [];
			override readonly allSources = [];
			override async query() { return { items: [], total: 0 }; }
		}();
		const service = createService(configuration, platformService, undefined, provider);
		await Event.toPromise(service.onDidChangeSources);
		const sourceChanges: (readonly string[] | undefined)[] = [];
		store.add(service.onDidChangeSources(event => sourceChanges.push(event.sourceIds)));
		const settle = async (fire: () => void) => {
			const before = sourceChanges.length;
			fire();
			await timeout(0);
			return sourceChanges.slice(before);
		};

		const unchangedActivity = await settle(() => {
			providerChanges.fire();
			providerChanges.fire();
		});
		const contentChangeSupersededByActivity = await settle(() => {
			marketplaceChanges.fire();
			providerChanges.fire();
		});
		marketplaces = [...marketplaces, { name: 'team-extras', source: 'GitHub: microsoft/team-extras', isDefault: false, managed: false, available: true }];
		const changedList = await settle(() => providerChanges.fire());

		const teamKit = getProviderMarketplaceSourceId('vscode-team-kit');
		const teamExtras = getProviderMarketplaceSourceId('team-extras');
		assert.deepStrictEqual({ unchangedActivity, contentChangeSupersededByActivity, changedList, listCalls }, {
			unchangedActivity: [],
			contentChangeSupersededByActivity: [[teamKit]],
			changedList: [[teamKit, teamExtras]],
			listCalls: 6,
		});
	});

	test('marks provider marketplaces from a GitHub Team, and signals when a marketplace becomes one', async () => {
		const providerChanges = store.add(new Emitter<void>());
		const marketplace = (name: string, overrides: Partial<ICustomizationMarketplaceInfo>): ICustomizationMarketplaceInfo =>
		({ name, source: `GitHub: owner/${name}`, isDefault: false, managed: false, available: true, ...overrides });
		let marketplaces = [marketplace('assigned', { team: true }), marketplace('assigned-and-managed', { team: true, managed: true }), marketplace('own', {})];
		const provider: ICustomizationMarketplaceManagementProvider = {
			onDidChange: providerChanges.event,
			onDidChangeMarketplaces: Event.None,
			list: async () => marketplaces,
			add: async () => marketplaces[0],
			queryMarketplace: async () => ({ items: [], total: 0 }),
			remove: async () => ({ removed: true }),
			refresh: async () => [],
		};
		const platformService = new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [];
			override readonly allSources = [];
			override async query() { return { items: [], total: 0 }; }
		}();
		const service = createService(createConfiguration([]), platformService, undefined, provider);
		await Event.toPromise(service.onDidChangeSources);
		const teamSources = () => service.sources.filter(source => source.teamProvided).map(source => source.displayName).sort();

		const initial = teamSources();
		const changed = Event.toPromise(service.onDidChangeSources);
		marketplaces = [marketplaces[0], marketplaces[1], marketplace('own', { team: true })];
		providerChanges.fire();
		const changedSourceIds = (await changed).sourceIds;

		assert.deepStrictEqual({ initial, changedSourceIds, updated: teamSources() }, {
			initial: ['assigned'],
			changedSourceIds: ['assigned', 'assigned-and-managed', 'own'].map(getProviderMarketplaceSourceId),
			updated: ['assigned', 'own'],
		});
	});

	test('chat session switches signal only session-bound marketplace sources', async () => {
		const configuration = createConfiguration([]);
		const marketplace = { name: 'vscode-team-kit', source: 'GitHub: microsoft/vscode-team-kit', isDefault: false, managed: false, available: true };
		const provider: ICustomizationMarketplaceManagementProvider = {
			onDidChange: Event.None,
			onDidChangeMarketplaces: Event.None,
			list: async () => [marketplace],
			add: async () => marketplace,
			queryMarketplace: async () => ({ items: [], total: 0 }),
			remove: async () => ({ removed: true }),
			refresh: async () => [],
		};
		const platformService = new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [];
			override readonly allSources = [];
			override async query() { return { items: [], total: 0 }; }
		}();
		const activeSessionResource = observableValue<URI>('activeSessionResource', URI.parse('vscode-chat-session://local/first'));
		const service = createService(configuration, platformService, undefined, provider, [], undefined, undefined, undefined, undefined, activeSessionResource);
		await Event.toPromise(service.onDidChangeSources);
		const sourceChanges: (readonly string[] | undefined)[] = [];
		store.add(service.onDidChangeSources(event => sourceChanges.push(event.sourceIds)));

		activeSessionResource.set(URI.parse('vscode-chat-session://local/second'), undefined);
		await timeout(0);

		assert.deepStrictEqual({
			scoped: sourceChanges.length > 0 && sourceChanges.every(sourceIds => sourceIds !== undefined),
			sourceIds: [...new Set(sourceChanges.flatMap(sourceIds => sourceIds ?? []))].sort(),
		}, {
			scoped: true,
			sourceIds: [CustomizationMarketplaceSources.AgentFinderPublicFeed.id, getProviderMarketplaceSourceId(marketplace.name)].sort(),
		});
	});

	test('strict marketplace policy does not query the public feed', async () => {
		const configuration = new TestConfigurationService();
		store.add(configuration.onDidChangeConfigurationEmitter);
		await configuration.setUserConfiguration(CustomizationMarketplaceConfiguration.MarketplaceEnabled, true);
		await configuration.setUserConfiguration(CustomizationMarketplaceConfiguration.AgentFinderPublicFeedEnabled, true);
		await configuration.setUserConfiguration(ChatConfiguration.PluginsEnabled, true);
		const customReference = parseMarketplaceReference('owner/catalog')!;
		let platformCalls = 0;
		let githubFeedCalls = 0;
		const pluginCalls: string[] = [];
		const instantiationService = store.add(new TestInstantiationService());
		instantiationService.stub(IConfigurationService, configuration);
		instantiationService.stub(IPlatformCustomizationMarketplaceService, new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [CustomizationMarketplaceSources.McpGallery];
			override async query() {
				platformCalls++;
				return { items: [] };
			}
		}());
		instantiationService.stub(IPluginMarketplaceService, new class extends mock<IPluginMarketplaceService>() {
			override readonly onDidChangeMarketplaces = Event.None;
			override isStrictMarketplacePolicyActive() { return true; }
			override getMarketplaceReferences() { return [customReference]; }
			override async queryMarketplacePlugins(options: IPluginMarketplaceQuery) {
				pluginCalls.push(customReference.canonicalId);
				return {
					items: [{
						name: 'Review', description: 'Code review', version: '1', source: 'review',
						sourceDescriptor: { kind: PluginSourceKind.RelativePath as const, path: 'review' },
						marketplace: customReference.displayLabel, marketplaceReference: customReference, marketplaceType: MarketplaceType.Copilot,
					}],
					total: 1,
					errors: [],
				};
			}
		}());
		registerHarnessServices(instantiationService, {
			async query() {
				githubFeedCalls++;
				return { items: [] };
			},
		});
		const service = store.add(instantiationService.createInstance(CustomizationMarketplaceWorkbenchService));
		const page = await service.query({}, CancellationToken.None);
		const customSourceId = getPluginCustomizationMarketplaceSourceId(customReference);
		assert.deepStrictEqual({
			sources: service.sources.map(source => source.id),
			items: page.items.map(item => [item.sourceId, item.displayName]),
			platformCalls, githubFeedCalls, pluginCalls,
		}, {
			sources: [CustomizationMarketplaceSources.McpGallery.id, customSourceId],
			items: [[customSourceId, 'Review']],
			platformCalls: 1,
			githubFeedCalls: 0,
			pluginCalls: [customReference.canonicalId],
		});
	});

	test('keeps all source metadata current when configured marketplaces change', async () => {
		const configuration = new TestConfigurationService({
			[CustomizationMarketplaceConfiguration.MarketplaceEnabled]: true,
			[ChatConfiguration.PluginsEnabled]: true,
		});
		store.add(configuration.onDidChangeConfigurationEmitter);
		const marketplaceChanges = store.add(new Emitter<void>());
		const references: ReturnType<typeof parseMarketplaceReference>[] = [];
		const instantiationService = store.add(new TestInstantiationService());
		instantiationService.stub(IConfigurationService, configuration);
		instantiationService.stub(IPlatformCustomizationMarketplaceService, new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [];
			override readonly allSources = [];
			override readonly onDidChangeSources = Event.None;
			override async query() { return { items: [] }; }
		}());
		instantiationService.stub(IPluginMarketplaceService, new class extends mock<IPluginMarketplaceService>() {
			override readonly onDidChangeMarketplaces = marketplaceChanges.event;
			override isStrictMarketplacePolicyActive() { return false; }
			override getMarketplaceReferences() { return references.filter(reference => reference !== undefined); }
		}());
		registerHarnessServices(instantiationService);
		const service = store.add(instantiationService.createInstance(CustomizationMarketplaceWorkbenchService));
		const before = service.allSources.map(source => source.id);
		const reference = parseMarketplaceReference('owner/catalog')!;
		references.push(reference);
		marketplaceChanges.fire();

		assert.deepStrictEqual({
			before,
			after: service.allSources.map(source => source.id),
		}, {
			before: [CustomizationMarketplaceSources.AgentFinderPublicFeed.id, CustomizationMarketplaceSources.PluginMarketplaces.id],
			after: [CustomizationMarketplaceSources.AgentFinderPublicFeed.id, CustomizationMarketplaceSources.PluginMarketplaces.id, getPluginCustomizationMarketplaceSourceId(reference)],
		});
	});

	test('enabled public and plugin feeds start together and retain source selection', async () => {
		const configuration = new TestConfigurationService();
		store.add(configuration.onDidChangeConfigurationEmitter);
		await configuration.setUserConfiguration(CustomizationMarketplaceConfiguration.MarketplaceEnabled, true);
		await configuration.setUserConfiguration(CustomizationMarketplaceConfiguration.AgentFinderPublicFeedEnabled, true);
		await configuration.setUserConfiguration(ChatConfiguration.PluginsEnabled, true);
		const publicResult = new DeferredPromise<ICustomizationMarketplaceSourcePage>();
		const pluginResult = new DeferredPromise<IPluginMarketplacePage>();
		const calls: string[] = [];
		const reference = parseMarketplaceReference('owner/catalog')!;
		const instantiationService = store.add(new TestInstantiationService());
		instantiationService.stub(IConfigurationService, configuration);
		instantiationService.stub(IPlatformCustomizationMarketplaceService, new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [CustomizationMarketplaceSources.McpGallery];
			override async query() { return { items: [] }; }
		}());
		instantiationService.stub(IPluginMarketplaceService, new class extends mock<IPluginMarketplaceService>() {
			override readonly onDidChangeMarketplaces = Event.None;
			override isStrictMarketplacePolicyActive() { return false; }
			override getMarketplaceReferences() { return [reference]; }
			override queryMarketplacePlugins() {
				calls.push('plugin');
				return pluginResult.p;
			}
		}());
		registerHarnessServices(instantiationService, {
			query: async () => {
				calls.push('public');
				return publicResult.p;
			},
		});
		const service = store.add(instantiationService.createInstance(CustomizationMarketplaceWorkbenchService));
		const pending = service.query({ pageSize: 2 }, CancellationToken.None);
		await Promise.resolve();
		const started = [...calls];
		await publicResult.complete({
			items: [{
				identifier: 'public', displayName: 'Public', description: '',
				mediaType: 'application/ai-skill', tags: [], capabilities: [], representativeQueries: [],
			}]
		});
		await pluginResult.complete({
			items: [{
				name: 'Plugin', description: 'Plugin from configured marketplace', version: '1', source: 'plugin',
				sourceDescriptor: { kind: PluginSourceKind.RelativePath, path: 'plugin' },
				marketplace: reference.displayLabel, marketplaceReference: reference, marketplaceType: MarketplaceType.Copilot,
			}],
			total: 1,
			errors: [],
		});
		const page = await pending;
		const pluginSourceId = getPluginCustomizationMarketplaceSourceId(reference);
		const selected = await service.query({ sourceIds: [pluginSourceId] }, CancellationToken.None);
		const search = await service.query({ query: 'plugin', pageSize: 2 }, CancellationToken.None);
		assert.deepStrictEqual({
			started, page: page.items.map(item => item.sourceId),
			selected: selected.items.map(item => item.sourceId),
			search: search.items.map(item => item.sourceId), calls,
		}, {
			started: ['public', 'plugin'], page: [pluginSourceId, 'agentFinder'],
			selected: [pluginSourceId], search: [pluginSourceId, 'agentFinder'],
			calls: ['public', 'plugin', 'plugin', 'public', 'plugin'],
		});
	});

	test('preserves recoverable public feed failures through the renderer composition', async () => {
		const configuration = new TestConfigurationService({
			[CustomizationMarketplaceConfiguration.MarketplaceEnabled]: true,
			[CustomizationMarketplaceConfiguration.AgentFinderPublicFeedEnabled]: true,
		});
		store.add(configuration.onDidChangeConfigurationEmitter);
		const service = createService(
			configuration,
			new class extends mock<ICustomizationMarketplaceService>() {
				override readonly sources = [CustomizationMarketplaceSources.McpGallery];
				override async query() { return { items: [] }; }
			}(),
			{
				async query() {
					return {
						items: [{
							identifier: 'public', displayName: 'Public', description: '',
							mediaType: 'application/ai-skill', tags: [], capabilities: [], representativeQueries: [],
						}],
						nextCursor: 'next',
						warning: 'Partial failure',
					};
				},
			},
		);
		const page = await service.query({ sourceIds: [CustomizationMarketplaceSources.AgentFinderPublicFeed.id], pageSize: 1 }, CancellationToken.None);
		assert.deepStrictEqual({
			items: page.items.map(item => item.identifier),
			hasMore: !!page.nextCursor,
			errors: page.sourceErrors,
		}, {
			items: ['public'],
			hasMore: true,
			errors: [{ sourceId: 'agentFinder', message: 'Partial failure' }],
		});
	});

	test('projects saved feeds into ordered Browse sections and preserves partial failures', async () => {
		const configuration = createConfiguration([CustomizationMarketplaceSources.AgentFinderPublicFeed.id]);
		const feedIds = {
			editorsPicks: 'feed_OufQ29dQsJosnkuqn7nf-Q',
			planBuildAndShip: 'feed_mi1XpaezpCJqxQXaxB1FZg',
			connectYourWork: 'feed__PqOfrWzroUguZ-KABZICA',
		};
		const entry = (identifier: string): ICustomizationMarketplaceEntry => ({
			identifier,
			displayName: identifier,
			description: `${identifier} description`,
			mediaType: CustomizationMarketplaceMediaType.Skill,
			tags: [],
			capabilities: [],
			representativeQueries: [],
		});
		const requests: string[] = [];
		const service = createService(
			configuration,
			new class extends mock<ICustomizationMarketplaceService>() {
				override readonly sources = [CustomizationMarketplaceSources.McpGallery];
				override async query() { return { items: [] }; }
			}(),
			{
				async query() { throw new Error('Feed retrieval must not search'); },
				async getFeed(_session, id) {
					requests.push(id);
					if (id === feedIds.planBuildAndShip) {
						throw new Error('Plan feed unavailable');
					}
					return { items: id === feedIds.editorsPicks ? [entry('first'), entry('second')] : [entry('third')] };
				},
			},
		);
		const sections = await service.getBrowseSections({}, CancellationToken.None);
		const excluded = await service.getBrowseSections({ sourceIds: [CustomizationMarketplaceSources.McpGallery.id] }, CancellationToken.None);

		assert.deepStrictEqual({
			sections,
			excluded,
			requests,
		}, {
			sections: {
				sourceId: CustomizationMarketplaceSources.AgentFinderPublicFeed.id,
				sections: [{
					id: feedIds.editorsPicks,
					title: 'Editor\'s picks',
					items: [entry('first'), entry('second')].map(item => ({ ...item, sourceId: CustomizationMarketplaceSources.AgentFinderPublicFeed.id })),
				}, {
					id: feedIds.connectYourWork,
					title: 'Connect your work',
					items: [{ ...entry('third'), sourceId: CustomizationMarketplaceSources.AgentFinderPublicFeed.id }],
				}],
				error: 'Plan feed unavailable',
			},
			excluded: undefined,
			requests: Object.values(feedIds),
		});
	});

	test('times out each curated feed independently and reports bounded health telemetry', async () => {
		const clock = sinon.useFakeTimers();
		store.add(toDisposable(() => clock.restore()));
		const configuration = createConfiguration([CustomizationMarketplaceSources.AgentFinderPublicFeed.id]);
		const telemetryService = new TestDataTelemetryService();
		let requestCount = 0;
		const service = createService(
			configuration,
			new class extends mock<ICustomizationMarketplaceService>() {
				override readonly sources = [];
				override async query() { return { items: [] }; }
			}(),
			{
				async query() { throw new Error('Unexpected search'); },
				getFeed(_session, _feedId, token) {
					requestCount++;
					return requestCount === 2
						? new Promise<ICustomizationMarketplaceSourcePage>((_resolve, reject) => {
							const listener = token.onCancellationRequested(() => {
								listener.dispose();
								reject(new CancellationError());
							});
						})
						: Promise.resolve({ items: [] });
				},
			},
			undefined,
			[],
			{ active: false, onDidChange: Event.None },
			telemetryService,
		);

		const resultPromise = service.getBrowseSections({}, CancellationToken.None);
		await clock.tickAsync(10_001);
		const result = await resultPromise;

		assert.deepStrictEqual({
			sections: result?.sections.map(section => section.title),
			error: result?.error,
			telemetry: telemetryService.events.map(event => ({
				name: event.name,
				feedSlot: event.data.feedSlot,
				outcome: event.data.outcome,
				availableCount: event.data.availableCount,
				unavailableCount: event.data.unavailableCount,
				cacheStatus: event.data.cacheStatus,
			})).sort((first, second) => String(first.feedSlot).localeCompare(String(second.feedSlot))),
		}, {
			sections: ['Editor\'s picks', 'Connect your work'],
			error: 'The Plan, build, and ship section took too long to load.',
			telemetry: [{
				name: 'chatCustomizationMarketplace.browseFeedLoaded',
				feedSlot: 'connectYourWork',
				outcome: 'success',
				availableCount: 0,
				unavailableCount: 0,
				cacheStatus: 'miss',
			}, {
				name: 'chatCustomizationMarketplace.browseFeedLoaded',
				feedSlot: 'editorsPicks',
				outcome: 'success',
				availableCount: 0,
				unavailableCount: 0,
				cacheStatus: 'miss',
			}, {
				name: 'chatCustomizationMarketplace.browseFeedLoaded',
				feedSlot: 'planBuildAndShip',
				outcome: 'timeout',
				availableCount: 0,
				unavailableCount: 0,
				cacheStatus: 'miss',
			}],
		});
	});

	test('reports curated sections independently as their feeds settle', async () => {
		const configuration = createConfiguration([CustomizationMarketplaceSources.AgentFinderPublicFeed.id]);
		const feeds = new Map<string, DeferredPromise<ICustomizationMarketplaceSourcePage>>();
		const service = createService(
			configuration,
			new class extends mock<ICustomizationMarketplaceService>() {
				override readonly sources = [];
				override async query() { return { items: [] }; }
			}(),
			{
				async query() { throw new Error('Unexpected search'); },
				getFeed(_session, feedId) {
					const result = new DeferredPromise<ICustomizationMarketplaceSourcePage>();
					feeds.set(feedId, result);
					return result.p;
				},
			},
		);
		const progress: { sections: readonly string[]; completed: number }[] = [];
		const result = service.getBrowseSections({}, CancellationToken.None, update => {
			progress.push({
				sections: update.result.sections.map(section => section.title),
				completed: update.completedSectionCount,
			});
		});
		await timeout(0);
		feeds.get('feed__PqOfrWzroUguZ-KABZICA')!.complete({ items: [] });
		await timeout(0);
		assert.deepStrictEqual(progress, [{ sections: ['Connect your work'], completed: 1 }]);
		feeds.get('feed_OufQ29dQsJosnkuqn7nf-Q')!.complete({ items: [] });
		feeds.get('feed_mi1XpaezpCJqxQXaxB1FZg')!.complete({ items: [] });
		assert.deepStrictEqual((await result)?.sections.map(section => section.title), [
			'Editor\'s picks',
			'Plan, build, and ship',
			'Connect your work',
		]);
	});

	test('ignores changes to the current default authentication session', () => {
		const authenticationChanges = store.add(new Emitter<{ providerId: string; label: string; event: AuthenticationSessionsChangeEvent }>());
		const defaultAccount = {
			authenticationProvider: { id: 'github', name: 'GitHub', enterprise: false },
			accountName: 'octocat',
			sessionId: 'default-session',
			enterprise: false,
		};
		const service = createService(
			createConfiguration([]),
			new class extends mock<ICustomizationMarketplaceService>() {
				override readonly sources = [];
				override async query() { return { items: [] }; }
			}(),
			undefined,
			undefined,
			[],
			{ active: false, onDidChange: Event.None },
			new TestDataTelemetryService(),
			new class extends mock<IDefaultAccountService>() {
				override readonly currentDefaultAccount = defaultAccount;
				override readonly onDidChangeDefaultAccount = Event.None;
			}(),
			new class extends mock<IAuthenticationService>() {
				override readonly onDidChangeSessions = authenticationChanges.event;
			}(),
		);
		let changes = 0;
		store.add(service.onDidChangeSources(() => changes++));
		const session = { id: defaultAccount.sessionId, accessToken: '', account: { id: 'octocat', label: 'octocat' }, scopes: [] };

		authenticationChanges.fire({ providerId: 'github', label: 'GitHub', event: { added: [], removed: [], changed: [session] } });
		const afterChanged = changes;
		authenticationChanges.fire({ providerId: 'github', label: 'GitHub', event: { added: [], removed: [session], changed: [] } });

		assert.deepStrictEqual({ afterChanged, afterRemoved: changes }, { afterChanged: 0, afterRemoved: 1 });
	});

	test('ignores session changes of a Microsoft default account', () => {
		const authenticationChanges = store.add(new Emitter<{ providerId: string; label: string; event: AuthenticationSessionsChangeEvent }>());
		const defaultAccount = {
			authenticationProvider: { id: 'microsoft', name: 'Microsoft', enterprise: false },
			accountName: 'alice',
			sessionId: 's1',
			enterprise: false,
		};
		const service = createService(
			createConfiguration([]),
			new class extends mock<ICustomizationMarketplaceService>() {
				override readonly sources = [];
				override async query() { return { items: [] }; }
			}(),
			undefined,
			undefined,
			[],
			{ active: false, onDidChange: Event.None },
			new TestDataTelemetryService(),
			new class extends mock<IDefaultAccountService>() {
				override readonly currentDefaultAccount = defaultAccount;
				override readonly onDidChangeDefaultAccount = Event.None;
			}(),
			new class extends mock<IAuthenticationService>() {
				override readonly onDidChangeSessions = authenticationChanges.event;
			}(),
		);
		let changes = 0;
		store.add(service.onDidChangeSources(() => changes++));
		const session = { id: defaultAccount.sessionId, accessToken: '', account: { id: 'alice', label: 'alice' }, scopes: [] };

		authenticationChanges.fire({ providerId: 'microsoft', label: 'Microsoft', event: { added: [], removed: [session], changed: [] } });

		assert.deepStrictEqual({ changes }, { changes: 0 });
	});

	test('uses SDK authentication recovery for the GitHub Feed', async () => {
		const configuration = createConfiguration([CustomizationMarketplaceSources.AgentFinderPublicFeed.id]);
		const signIns: CancellationToken[] = [];
		const service = createService(
			configuration,
			new class extends mock<ICustomizationMarketplaceService>() {
				override readonly sources = [CustomizationMarketplaceSources.McpGallery];
				override async query() { return { items: [] }; }
			}(),
			{
				async query() { return { items: [] }; },
				getRecoveryAction() {
					return { label: 'Sign In', kind: 'signIn' as const, groupId: CustomizationMarketplaceRecoveryGroup.GitHubDefaultAccount, async run(token) { signIns.push(token); } };
				},
			},
		);
		const action = service.getSourceRecoveryAction(CustomizationMarketplaceSources.AgentFinderPublicFeed.id);
		await action?.run(CancellationToken.None);

		assert.deepStrictEqual({
			label: action?.label,
			kind: action?.kind,
			groupId: action?.groupId,
			signIns,
		}, {
			label: 'Sign In',
			kind: 'signIn',
			groupId: CustomizationMarketplaceRecoveryGroup.GitHubDefaultAccount,
			signIns: [CancellationToken.None],
		});
	});

	for (const cancellationReason of ['request', 'disabled'] as const) {
		test(`cancels SDK feed retrieval when ${cancellationReason}`, async () => {
			const configuration = createConfiguration([CustomizationMarketplaceSources.AgentFinderPublicFeed.id]);
			const pending = new DeferredPromise<ICustomizationMarketplaceSourcePage>();
			const cancellation = store.add(new CancellationTokenSource());
			const tokens: CancellationToken[] = [];
			const service = createService(
				configuration,
				new class extends mock<ICustomizationMarketplaceService>() {
					override readonly sources = [];
					override async query() { return { items: [] }; }
				}(),
				{
					async query() { throw new Error('Unexpected search'); },
					getFeed(_session, _feedId, token) {
						tokens.push(token);
						return pending.p;
					},
				},
			);
			const result = service.getBrowseSections({}, cancellation.token);
			const rejected = assert.rejects(result, isCancellationError);
			if (cancellationReason === 'request') {
				cancellation.cancel();
			} else {
				await setEnabled(configuration, CustomizationMarketplaceConfiguration.AgentFinderPublicFeedEnabled, false);
			}
			await rejected;
			await pending.complete({ items: [] });
			assert.deepStrictEqual(tokens.map(token => token.isCancellationRequested), [true, true, true]);
		});
	}


	test('GitHub Feed exposes only the active harness recovery action', async () => {
		const configuration = createConfiguration([CustomizationMarketplaceSources.AgentFinderPublicFeed.id]);
		const recoveries: CancellationToken[] = [];
		const harnessProvider: ICustomizationMarketplaceSearchProvider = {
			async query() { return { items: [] }; },
			getRecoveryAction() {
				return {
					label: 'Sign In',
					kind: 'signIn',
					groupId: CustomizationMarketplaceRecoveryGroup.GitHubDefaultAccount,
					async run(token) { recoveries.push(token); },
				};
			},
		};
		const service = createService(
			configuration,
			new class extends mock<ICustomizationMarketplaceService>() { }(),
			harnessProvider,
		);

		const action = service.getSourceRecoveryAction(CustomizationMarketplaceSources.AgentFinderPublicFeed.id);
		await action?.run(CancellationToken.None);

		assert.deepStrictEqual({
			label: action?.label,
			kind: action?.kind,
			groupId: action?.groupId,
			recoveries,
		}, {
			label: 'Sign In',
			kind: 'signIn',
			groupId: CustomizationMarketplaceRecoveryGroup.GitHubDefaultAccount,
			recoveries: [CancellationToken.None],
		});
	});


	test('uses the active harness catalog provider instead of the platform public feed', async () => {
		const configuration = createConfiguration([CustomizationMarketplaceSources.AgentFinderPublicFeed.id]);
		let platformQueries = 0;
		const platformService = new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [CustomizationMarketplaceSources.AgentFinderPublicFeed];
			override async query() {
				platformQueries++;
				return { items: [] };
			}
		}();
		const harnessQueries: ICustomizationMarketplaceSourceQuery[] = [];
		const harnessProvider: ICustomizationMarketplaceSearchProvider = {
			async query(_session, options) {
				harnessQueries.push(options);
				return {
					items: [{
						identifier: 'sdk-selection',
						displayName: 'SDK Skill',
						description: '',
						mediaType: CustomizationMarketplaceMediaType.Skill,
						tags: [],
						capabilities: [],
						representativeQueries: [],
					}],
				};
			},
		};
		const service = createService(configuration, platformService, harnessProvider);

		const page = await service.query({ query: 'sdk' }, CancellationToken.None);

		assert.deepStrictEqual({
			platformQueries,
			harnessQueries,
			items: page.items.map(item => ({ sourceId: item.sourceId, identifier: item.identifier })),
		}, {
			platformQueries: 0,
			harnessQueries: [{ query: 'sdk', mediaType: undefined, pageSize: 30, cursor: undefined }],
			items: [{ sourceId: CustomizationMarketplaceSources.AgentFinderPublicFeed.id, identifier: 'sdk-selection' }],
		});
	});

	test('does not fall back to a platform GitHub Feed while the harness catalog is unavailable', async () => {
		const configuration = createConfiguration([CustomizationMarketplaceSources.AgentFinderPublicFeed.id]);
		let platformQueries = 0;
		const platformService = new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [CustomizationMarketplaceSources.AgentFinderPublicFeed];
			override async query() {
				platformQueries++;
				return {
					items: [{
						sourceId: CustomizationMarketplaceSources.AgentFinderPublicFeed.id,
						identifier: 'rest-result',
						displayName: 'REST result',
						description: '',
						mediaType: CustomizationMarketplaceMediaType.Skill,
						tags: [],
						capabilities: [],
						representativeQueries: [],
					}],
				};
			}
		}();
		const service = createService(configuration, platformService, { query: async () => undefined });

		const page = await service.query({}, CancellationToken.None);

		assert.deepStrictEqual({
			platformQueries,
			items: page.items.map(item => item.identifier),
		}, {
			platformQueries: 0,
			items: [],
		});
	});

	test('forwards an opaque backend cursor without decoding it or exposing it in the combined cursor', async () => {
		const opaque = 'opaque+/=&{"installation":"not-provenance"}';
		const calls: ICustomizationMarketplaceSourceQuery[] = [];
		const configuration = createConfiguration(['agentFinder']);
		const harnessProvider: ICustomizationMarketplaceSearchProvider = {
			async query(_session, options) {
				calls.push(options);
				return {
					items: [{
						identifier: options.cursor ? 'second' : 'first', displayName: 'Mail', description: '',
						mediaType: CustomizationMarketplaceMediaType.McpServer, tags: [], capabilities: [], representativeQueries: [], score: 50,
					}],
					total: 2,
					nextCursor: options.cursor ? undefined : opaque,
				};
			},
		};
		const service = createService(configuration, new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [CustomizationMarketplaceSources.McpGallery];
			override async query() { return { items: [] }; }
		}(), harnessProvider);
		const first = await service.query({ query: 'mail', pageSize: 1 }, CancellationToken.None);
		const second = await service.query({ query: 'mail', pageSize: 1, cursor: first.nextCursor }, CancellationToken.None);
		assert.deepStrictEqual({
			calls,
			items: [first, second].flatMap(page => page.items.map(item => [item.identifier, item.installation])),
			exposesBackendCursor: first.nextCursor?.token === opaque,
		}, {
			calls: [
				{ query: 'mail', mediaType: undefined, pageSize: 1, cursor: undefined },
				{ query: 'mail', mediaType: undefined, pageSize: 1, cursor: opaque },
			],
			items: [['first', undefined], ['second', undefined]],
			exposesBackendCursor: false,
		});
	});


	test('activating strict marketplace policy cancels an in-flight public feed query', async () => {
		const configuration = createConfiguration(['agentFinder']);
		const policyChanges = store.add(new Emitter<void>());
		const marketplacePolicy = { active: false, onDidChange: policyChanges.event };
		const publicResponse = new DeferredPromise<ICustomizationMarketplaceSourcePage>();
		const tokens: CancellationToken[] = [];
		let publicCalls = 0;
		const harnessProvider: ICustomizationMarketplaceSearchProvider = {
			query(_session, _options, token) {
				publicCalls++;
				tokens.push(token);
				return publicResponse.p;
			},
		};
		const service = createService(configuration, new class extends mock<ICustomizationMarketplaceService>() {
			override readonly sources = [CustomizationMarketplaceSources.McpGallery];
			override async query() { return { items: [] }; }
		}(), harnessProvider, undefined, [], marketplacePolicy);
		const pending = service.query({ sourceIds: [CustomizationMarketplaceSources.AgentFinderPublicFeed.id] }, CancellationToken.None);
		const cancelled = assert.rejects(pending, isCancellationError);
		await configuration.setUserConfiguration('chat.plugins.strictMarketplaces', []);
		configuration.onDidChangeConfigurationEmitter.fire(new class extends mock<IConfigurationChangeEvent>() {
			override affectsConfiguration(section: string): boolean { return section === 'chat.plugins.strictMarketplaces'; }
		}());
		assert.deepStrictEqual(tokens.map(token => token.isCancellationRequested), [false]);
		marketplacePolicy.active = true;
		policyChanges.fire();
		await cancelled;
		await publicResponse.complete({ items: [] });
		await assert.rejects(service.query({ sourceIds: [CustomizationMarketplaceSources.AgentFinderPublicFeed.id] }, CancellationToken.None), isCancellationError);
		assert.deepStrictEqual({
			publicCalls,
			tokensCancelled: tokens.map(token => token.isCancellationRequested),
			sources: service.sources.map(source => source.id),
			listening: configuration.onDidChangeConfigurationEmitter.hasListeners(),
		}, {
			publicCalls: 1,
			tokensCancelled: [true],
			sources: [CustomizationMarketplaceSources.McpGallery.id],
			listening: false,
		});
	});


});

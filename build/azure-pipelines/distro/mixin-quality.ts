/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import fs from 'fs';
import path from 'path';

interface IBuiltInExtension {
	readonly name: string;
	readonly version: string;
	readonly repo: string;
	readonly metadata: any;
}

interface OSSProduct {
	readonly builtInExtensions: IBuiltInExtension[];
	readonly webBuiltInExtensions?: IBuiltInExtension[];
}

interface Product {
	defaultChatAgent?: unknown;
	builtInExtensionsEnabledWithAutoUpdates?: string[];
	trustedExtensionAuthAccess?: string[] | Record<string, string[]>;
	readonly builtInExtensions?: IBuiltInExtension[] | { 'include'?: IBuiltInExtension[]; 'exclude'?: string[] };
	readonly webBuiltInExtensions?: IBuiltInExtension[];
}

function isNotCopilotExtension(id: string): boolean {
	return !/^github\.copilot(?:$|-)/i.test(id);
}

function log(...args: unknown[]): void {
	console.log(`[${new Date().toLocaleTimeString('en', { hour12: false })}]`, '[distro]', ...args);
}

function main() {
	const quality = process.env['VSCODE_QUALITY'];

	if (!quality) {
		throw new Error('Missing VSCODE_QUALITY, skipping mixin');
	}

	log(`Mixing in distro quality...`);

	const basePath = `.build/distro/mixin/${quality}`;

	for (const name of fs.readdirSync(basePath)) {
		const distroPath = path.join(basePath, name);
		const ossPath = path.relative(basePath, distroPath);

		if (ossPath === 'product.json') {
			const distro = JSON.parse(fs.readFileSync(distroPath, 'utf8')) as Product;
			const oss = JSON.parse(fs.readFileSync(ossPath, 'utf8')) as OSSProduct;
			let builtInExtensions = oss.builtInExtensions;

			if (Array.isArray(distro.builtInExtensions)) {
				throw new Error('Unexpected builtInExtensions array, expected object with include/exclude or array of extensions');

			} else if (distro.builtInExtensions) {
				const include = distro.builtInExtensions['include'] ?? [];
				const exclude = distro.builtInExtensions['exclude'] ?? [];

				log('OSS built-in extensions:', builtInExtensions.map(e => e.name));
				log('Including built-in extensions:', include.map(e => e.name));
				log('Excluding built-in extensions:', exclude);

				builtInExtensions = builtInExtensions.filter(ext => !include.find(e => e.name === ext.name) && !exclude.find(name => name === ext.name));
				builtInExtensions = [...builtInExtensions, ...include];

				log('Final built-in extensions:', builtInExtensions.map(e => e.name));
			} else {
				log('Inheriting OSS built-in extensions', builtInExtensions.map(e => e.name));
			}

			delete distro.defaultChatAgent;
			const trustedAccess = distro.trustedExtensionAuthAccess;
			const trustedExtensionAuthAccess = Array.isArray(trustedAccess)
				? trustedAccess.filter(isNotCopilotExtension)
				: trustedAccess && Object.fromEntries(Object.entries(trustedAccess).map(([provider, ids]) => [provider, ids.filter(isNotCopilotExtension)]));
			const result = {
				...distro,
				builtInExtensions: builtInExtensions.filter(extension => isNotCopilotExtension(extension.name)),
				webBuiltInExtensions: (distro.webBuiltInExtensions ?? oss.webBuiltInExtensions)?.filter(extension => isNotCopilotExtension(extension.name)),
				builtInExtensionsEnabledWithAutoUpdates: (distro.builtInExtensionsEnabledWithAutoUpdates ?? []).filter(isNotCopilotExtension),
				trustedExtensionAuthAccess,
			};
			fs.writeFileSync(ossPath, JSON.stringify(result, null, '\t'), 'utf8');
		} else {
			fs.cpSync(distroPath, ossPath, { force: true, recursive: true });
		}

		log(distroPath, '✔︎');
	}
}

main();

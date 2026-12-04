/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { Application, Logger } from '../../../../automation';
import { createApp, installAppAfterHandler, installDiagnosticsHandler, suiteCrashPath, suiteLogsPath } from '../../utils';

export function setup(logger: Logger) {
	describe('Agents Window', () => {
		installDiagnosticsHandler(logger);
		before(async function () {
			const suiteName = this.test?.parent?.title ?? 'Agents Window';
			this.app = createApp({
				...this.defaultOptions,
				logsPath: suiteLogsPath(this.defaultOptions, suiteName),
				crashesPath: suiteCrashPath(this.defaultOptions, suiteName),
			});
			const app = this.app as Application;
			await app.start();
			const windowsBefore = app.code.driver.getAllWindows().length;
			await app.workbench.agentsWindow.openCurrentFolderInAgentsWindow();
			await app.workbench.agentsWindow.switchToAgentsWindow(windowsBefore);
		});
		installAppAfterHandler();

		it('recovers when the command palette loses focus before finding New Session', async function () {
			const app = this.app as Application;
			await app.workbench.agentsWindow.waitForNewSessionView();
			const inputSelector = `.sessions-shared-chat-input .interactive-input-part .monaco-editor[role="code"] ${app.code.editContextEnabled ? '.native-edit-context' : 'textarea'}`;
			const interruption = await app.code.driver.currentPage.evaluateHandle(selector => {
				const chatInput = document.querySelector<HTMLElement>(selector);
				if (!chatInput) {
					throw new Error('New-session chat input not found');
				}
				let interrupted = false;
				const interruptFocus = (event: Event) => {
					if (event.target instanceof HTMLInputElement && event.target.matches('.quick-input-box input') && event.target.value === '>workbench.action.sessions.newChat') {
						document.removeEventListener('input', interruptFocus);
						chatInput.focus();
						interrupted = true;
					}
				};
				document.addEventListener('input', interruptFocus);
				return {
					get interrupted() { return interrupted; },
					dispose: () => document.removeEventListener('input', interruptFocus),
				};
			}, inputSelector);
			try {
				await app.workbench.agentsWindow.startNewSession();
				assert.strictEqual(await interruption.evaluate(state => state.interrupted), true);
			} finally {
				await interruption.evaluate(state => state.dispose());
				await interruption.dispose();
			}
		});
	});
}

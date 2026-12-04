/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { MessageAttachment } from '../state/protocol/state.js';
import { isObject } from '../../../../base/common/types.js';

export interface IAttachmentDetail {
	readonly type: string;
	readonly raw: Record<string, unknown>;
	readonly text?: string;
	readonly url?: string;
}

export function readAttachmentDetail(attachment: Pick<MessageAttachment, '_meta'>): IAttachmentDetail | undefined {
	const value = attachment._meta?.['vscode.attachmentDetail'] as Record<string, unknown> | undefined;
	if (!isObject(value) || typeof value.type !== 'string') {
		return undefined;
	}
	return { type: value.type, raw: value, text: typeof value.text === 'string' ? value.text : undefined, url: typeof value.url === 'string' ? value.url : undefined };
}

export function withAttachmentDetail<T extends MessageAttachment>(attachment: T, detail: Record<string, unknown>): T {
	return { ...attachment, _meta: { ...attachment._meta, 'vscode.attachmentDetail': detail } };
}

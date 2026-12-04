/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IAgentHostPlanReview } from '../agentHostPlanReview.js';
import { ChatInputAnswerState, ChatInputAnswerValueKind, ChatInputResponseKind, type ChatInputAnswer, type ChatInputRequest } from '../state/protocol/state.js';
import { readVSCodePlanReview } from './vscode/planReview.js';

export interface IAgentPlanReviewResult {
	readonly rejected: boolean;
	readonly actionId?: string;
	readonly action?: string;
	readonly feedback?: string;
	readonly feedbackOverall?: string;
}

export interface IAgentPlanReviewCompletion {
	readonly response: ChatInputResponseKind;
	readonly answers?: Record<string, ChatInputAnswer>;
}

/** Client-side presentation and answer codecs; the original protocol request remains unchanged. */
export interface IAgentPlanReview {
	readonly review: Omit<IAgentHostPlanReview, 'answerQuestionId'>;
	toInputCompletion(result: IAgentPlanReviewResult): IAgentPlanReviewCompletion;
	fromInputCompletion(response: ChatInputResponseKind, answers: Record<string, ChatInputAnswer> | undefined): IAgentPlanReviewResult | undefined;
}

function submittedTextAnswer(value: string): ChatInputAnswer {
	return { state: ChatInputAnswerState.Submitted, value: { kind: ChatInputAnswerValueKind.Text, value } };
}

function submittedSelectedAnswer(value: string, feedback?: string): ChatInputAnswer {
	return {
		state: ChatInputAnswerState.Submitted,
		value: {
			kind: ChatInputAnswerValueKind.Selected,
			value,
			...(feedback ? { freeformValues: [feedback] } : {}),
		},
	};
}

/** Selects one complete convention for both live requests and restored response parts. */
export function readAgentPlanReview(request: ChatInputRequest): IAgentPlanReview | undefined {
	const review = readVSCodePlanReview(request);
	if (!review) {
		return undefined;
	}

	return {
		review,
		toInputCompletion: result => {
			const feedback = result.feedback?.trim();
			const action = (result.actionId ? review.actions.find(action => action.id === result.actionId) : undefined)
				?? (result.action ? review.actions.find(action => action.label === result.action) : undefined);
			if (feedback) {
				return {
					response: ChatInputResponseKind.Accept,
					answers: {
						[review.answerQuestionId]: action ? submittedSelectedAnswer(action.id, feedback) : submittedTextAnswer(feedback),
					},
				};
			}
			if (result.rejected || !action) {
				return { response: ChatInputResponseKind.Decline };
			}
			return {
				response: ChatInputResponseKind.Accept,
				answers: { [review.answerQuestionId]: submittedSelectedAnswer(action.id) },
			};
		},
		fromInputCompletion: (response, answers) => {
			if (response === ChatInputResponseKind.Decline) {
				return { rejected: true };
			}
			if (response !== ChatInputResponseKind.Accept) {
				return undefined;
			}
			const answer = answers?.[review.answerQuestionId];
			if (!answer || answer.state === ChatInputAnswerState.Skipped) {
				return undefined;
			}
			const value = answer.value;
			if (value.kind === ChatInputAnswerValueKind.Text) {
				const feedback = value.value.trim();
				return feedback ? { rejected: false, feedback, feedbackOverall: feedback } : undefined;
			}
			if (value.kind !== ChatInputAnswerValueKind.Selected) {
				return undefined;
			}
			const action = review.actions.find(action => action.id === value.value);
			const freeform = value.freeformValues?.find(value => value.trim().length > 0)?.trim();
			return {
				rejected: false,
				action: action?.label ?? value.value,
				actionId: action?.id ?? value.value,
				...(freeform ? { feedback: freeform, feedbackOverall: freeform } : {}),
			};
		},
	};
}

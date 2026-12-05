import { configure, defineTask, type ConversationId } from "@earendil-works/pi-durable";
import { DEFAULT_MAX_OPEN_PRS, isGitRemoteAuthError, type GitHubPrSummary } from "../git.ts";
import {
	makePrKey,
	PollNowSignal,
	pollSignalKey,
	PrStateDoc,
	ShepherdRegistryDoc,
	type PrLifecycleStatus,
	type PrState,
	type TrackedPrRef,
	type WatchedRepo,
} from "../state.ts";
import { checkBudgetExceeded } from "./budget.ts";
import { shouldAutoReviewPr } from "./filters.ts";
import { buildReviewPrompt } from "./prompts.ts";
import type { PollerCheckpoint, PollerInput, PrShepherdExtensionOptions } from "./types.ts";

function initPrDoc(
	prDoc: PrState,
	repo: WatchedRepo,
	prKey: string,
	pr: GitHubPrSummary,
	worktreePath: string,
	status: PrLifecycleStatus,
): void {
	prDoc.key = prKey;
	prDoc.ownerRepo = repo.ownerRepo;
	prDoc.localRepoPath = repo.localPath;
	prDoc.number = pr.number;
	prDoc.title = pr.title;
	prDoc.author = pr.author;
	prDoc.url = pr.url;
	prDoc.baseRef = pr.baseRefName;
	prDoc.headRef = pr.headRefName;
	prDoc.headSha = pr.headRefOid;
	prDoc.isDraft = pr.isDraft;
	if (pr.labels && pr.labels.length > 0) prDoc.labels = [...pr.labels];
	prDoc.worktreePath = worktreePath;
	if (pr.createdAt !== undefined) prDoc.createdAt = pr.createdAt;
	prDoc.status = status;
	if (pr.mergeable !== undefined) prDoc.mergeable = pr.mergeable;
	if (pr.mergeStateStatus !== undefined) prDoc.mergeStateStatus = pr.mergeStateStatus;
	if (pr.reviewDecision !== undefined) prDoc.reviewDecision = pr.reviewDecision;
	if (pr.approvedBy && pr.approvedBy.length > 0) prDoc.approvedBy = [...pr.approvedBy];
	if (pr.requestedReviewers && pr.requestedReviewers.length > 0) {
		prDoc.requestedReviewers = [...pr.requestedReviewers];
	}
	if (pr.commentCount !== undefined) prDoc.commentCount = pr.commentCount;
	prDoc.hasUnreadComments = false;
}

function createTrackedRef(
	repo: WatchedRepo,
	prKey: string,
	conversationId: ConversationId,
	pr: GitHubPrSummary,
	worktreePath: string,
	nextFailedNames: string[] | undefined,
	nextLabels: string[] | undefined,
	nextApprovedBy: string[] | undefined,
	nextRequestedReviewers: string[] | undefined,
): TrackedPrRef {
	return {
		key: prKey,
		ownerRepo: repo.ownerRepo,
		localRepoPath: repo.localPath,
		number: pr.number,
		conversationId,
		title: pr.title,
		author: pr.author,
		url: pr.url,
		baseRef: pr.baseRefName,
		headRef: pr.headRefName,
		headSha: pr.headRefOid,
		isDraft: pr.isDraft,
		worktreePath,
		...(pr.createdAt !== undefined ? { createdAt: pr.createdAt } : {}),
		updatedAt: pr.updatedAt,
		...(pr.ciOverall !== undefined ? { ciOverall: pr.ciOverall } : {}),
		...(pr.ciFailedCount !== undefined ? { ciFailedCount: pr.ciFailedCount } : {}),
		...(nextFailedNames !== undefined ? { ciFailedNames: nextFailedNames } : {}),
		...(pr.mergeable !== undefined ? { mergeable: pr.mergeable } : {}),
		...(pr.mergeStateStatus !== undefined ? { mergeStateStatus: pr.mergeStateStatus } : {}),
		...(pr.reviewDecision !== undefined ? { reviewDecision: pr.reviewDecision } : {}),
		...(nextApprovedBy !== undefined ? { approvedBy: nextApprovedBy } : {}),
		...(nextRequestedReviewers !== undefined ? { requestedReviewers: nextRequestedReviewers } : {}),
		...(nextLabels !== undefined ? { labels: nextLabels } : {}),
		...(pr.commentCount !== undefined
			? { commentCount: pr.commentCount, lastSeenCommentCount: pr.commentCount, hasUnreadComments: false }
			: {}),
	};
}

function applyCommonMetadata(
	tracked: TrackedPrRef,
	prDoc: PrState,
	pr: GitHubPrSummary,
	nextFailedNames: string[] | undefined,
	nextLabels: string[] | undefined,
	nextApprovedBy: string[] | undefined,
	nextRequestedReviewers: string[] | undefined,
): void {
	tracked.title = pr.title;
	tracked.baseRef = pr.baseRefName;
	tracked.headRef = pr.headRefName;
	tracked.headSha = pr.headRefOid;
	tracked.isDraft = pr.isDraft;
	if (pr.createdAt !== undefined) {
		tracked.createdAt = pr.createdAt;
		prDoc.createdAt = pr.createdAt;
	}
	tracked.updatedAt = pr.updatedAt;
	tracked.url = pr.url;
	if (pr.ciOverall !== undefined) tracked.ciOverall = pr.ciOverall;
	if (pr.ciFailedCount !== undefined) tracked.ciFailedCount = pr.ciFailedCount;
	if (nextFailedNames !== undefined) tracked.ciFailedNames = nextFailedNames;
	if (pr.mergeable !== undefined) tracked.mergeable = pr.mergeable;
	if (pr.mergeStateStatus !== undefined) tracked.mergeStateStatus = pr.mergeStateStatus;
	if (pr.reviewDecision !== undefined) tracked.reviewDecision = pr.reviewDecision;
	if (nextApprovedBy !== undefined) tracked.approvedBy = nextApprovedBy;
	else delete tracked.approvedBy;
	if (nextRequestedReviewers !== undefined) tracked.requestedReviewers = nextRequestedReviewers;
	else delete tracked.requestedReviewers;
	if (nextLabels !== undefined) tracked.labels = nextLabels;
	else delete tracked.labels;

	prDoc.title = pr.title;
	prDoc.baseRef = pr.baseRefName;
	prDoc.headRef = pr.headRefName;
	prDoc.headSha = pr.headRefOid;
	prDoc.isDraft = pr.isDraft;
	if (nextLabels !== undefined) prDoc.labels = nextLabels;
	else delete prDoc.labels;
	prDoc.url = pr.url;
	if (pr.mergeable !== undefined) prDoc.mergeable = pr.mergeable;
	if (pr.mergeStateStatus !== undefined) prDoc.mergeStateStatus = pr.mergeStateStatus;
	if (pr.reviewDecision !== undefined) prDoc.reviewDecision = pr.reviewDecision;
	if (nextApprovedBy !== undefined) prDoc.approvedBy = nextApprovedBy;
	else delete prDoc.approvedBy;
	if (nextRequestedReviewers !== undefined) prDoc.requestedReviewers = nextRequestedReviewers;
	else delete prDoc.requestedReviewers;
	if (pr.commentCount !== undefined) prDoc.commentCount = pr.commentCount;
}

const MAX_REPO_POLL_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
		while (true) {
			const idx = nextIndex++;
			if (idx >= items.length) break;
			results[idx] = await fn(items[idx]!, idx);
		}
	});
	await Promise.all(workers);
	return results;
}

export function createPollerTask(options: PrShepherdExtensionOptions) {
	return defineTask<PollerInput, PollerCheckpoint, null>({
		name: "pr-shepherd.poller",
		version: 1,
		initial: () => ({ phase: "poll" }),
		phases: {
			poll: async (_task, runtime, context) => {
				const registryState = await runtime.snapshot(ShepherdRegistryDoc, context);
				const repos = Object.values(registryState?.repos ?? {});
				let viewerLogin = registryState?.viewerLogin;
				if (!viewerLogin && repos.length > 0 && options.adapter.getViewerLogin) {
					try {
						const detected = await options.adapter.getViewerLogin(repos[0]!.localPath, {
							signal: runtime.signal,
						});
						if (detected?.trim()) {
							viewerLogin = detected.trim();
							await runtime.commit(async (tx) => {
								const reg = await tx.doc(ShepherdRegistryDoc);
								reg.viewerLogin = viewerLogin;
								return undefined;
							}, context);
						}
					} catch {
						// Non-fatal: viewer identity is best-effort
					}
				}
				let lastError: string | undefined;
				let deferredByConcurrency = false;
				const maxConcurrent = options.maxConcurrentReviews ?? 3;
				const maxOpenPrs = Math.max(1, Math.floor(options.maxOpenPrs ?? DEFAULT_MAX_OPEN_PRS));
				let activeWorking = options.getWorkingCount ? await options.getWorkingCount(context).catch(() => 0) : 0;

				// Fetch open PR lists across watched repos in parallel (bounded concurrency)
				// so multi-repo setups don't pay N x sequential `gh pr list` round-trips.
				const repoPollResults = await mapWithConcurrency(repos, MAX_REPO_POLL_CONCURRENCY, async (repo) => {
					if (runtime.signal.aborted) return { repo, aborted: true as const };
					try {
						const openPrs = await options.adapter.listOpenPrs(repo.localPath, {
							limit: maxOpenPrs,
							signal: runtime.signal,
						});
						return { repo, openPrs };
					} catch (error) {
						return {
							repo,
							error: `${repo.ownerRepo}: ${error instanceof Error ? error.message : String(error)}`,
						};
					}
				});

				for (const pollRes of repoPollResults) {
					if (runtime.signal.aborted) return;
					if ("aborted" in pollRes) return;
					const { repo } = pollRes;
					if ("error" in pollRes && pollRes.error !== undefined) {
						lastError = pollRes.error;
						options.onEvent?.(`Poll error for ${lastError}`);
						continue;
					}
					const openPrs = pollRes.openPrs;

					const possiblyTruncated = openPrs.length >= maxOpenPrs;
					// `listOpenPrs` already returns every open PR, drafts included.
					// Draft eligibility is applied later. Dropping drafts from this set
					// makes a ready→draft flip look closed and destroys its conversation.
					const activeOpenKeys = new Set(openPrs.map((pr) => makePrKey(repo.ownerRepo, pr.number)));

					const preReg = await runtime.snapshot(ShepherdRegistryDoc, context);
					const stalePrs = Object.values(preReg?.prs ?? {}).filter(
						(tracked) => tracked.ownerRepo === repo.ownerRepo && !activeOpenKeys.has(tracked.key),
					);
					let removedAnyStale = false;
					if (possiblyTruncated && stalePrs.length > 0 && !options.adapter.getPrState) {
						options.onEvent?.(
							`Skipping stale PR cleanup for ${repo.ownerRepo}: open PR list hit limit (${maxOpenPrs}) and state verification is unavailable.`,
						);
					} else {
						for (const stale of stalePrs) {
							if (runtime.signal.aborted) return;
							if (possiblyTruncated && options.adapter.getPrState) {
								let actualState: "OPEN" | "CLOSED" | "MERGED" | "UNKNOWN" = "UNKNOWN";
								try {
									actualState = await options.adapter.getPrState(stale.localRepoPath, stale.number, {
										signal: runtime.signal,
									});
								} catch (err) {
									options.onEvent?.(
										`Skipping removal of ${stale.key}: list hit limit (${maxOpenPrs}) and state check failed (${err instanceof Error ? err.message : String(err)})`,
									);
									continue;
								}
								if (actualState === "OPEN" || actualState === "UNKNOWN") continue;
							}
							const staleConv = await runtime.conversation(stale.conversationId, context);
							if (staleConv) await staleConv.abort(context).catch(() => {});
							await runtime.commit(async (tx) => {
								const reg = await tx.doc(ShepherdRegistryDoc);
								const tracked = reg.prs[stale.key];
								if (tracked && tracked.conversationId === stale.conversationId) delete reg.prs[stale.key];
								const prDoc = await tx.doc(PrStateDoc, stale.conversationId);
								prDoc.status = "closed";
								return undefined;
							}, context);
							removedAnyStale = true;
							if (options.adapter.removeWorktree && stale.worktreePath) {
								await options.adapter
									.removeWorktree({ localRepoPath: stale.localRepoPath, worktreePath: stale.worktreePath })
									.catch(() => {});
							}
							options.onEvent?.(`Removed closed/merged PR ${stale.key} (${stale.title})`);
							await options.onPrClosed?.(stale.key);
						}
					}

					const repoReg = removedAnyStale ? await runtime.snapshot(ShepherdRegistryDoc, context) : preReg;
					for (const pr of openPrs) {
						if (runtime.signal.aborted) return;

						const prKey = makePrKey(repo.ownerRepo, pr.number);
						const existing = repoReg?.prs[prKey];
						const nextLabels = pr.labels && pr.labels.length > 0 ? [...pr.labels] : undefined;
						const nextFailedNames = pr.ciFailedNames ? [...pr.ciFailedNames] : undefined;
						const nextApprovedBy = pr.approvedBy && pr.approvedBy.length > 0 ? [...pr.approvedBy] : undefined;
						const nextRequestedReviewers =
							pr.requestedReviewers && pr.requestedReviewers.length > 0 ? [...pr.requestedReviewers] : undefined;

						const syncMetadataIfChanged = async (target: TrackedPrRef | undefined): Promise<void> => {
							if (!target) return;
							const ciChanged =
								target.ciOverall !== pr.ciOverall ||
								target.ciFailedCount !== pr.ciFailedCount ||
								JSON.stringify(target.ciFailedNames ?? []) !== JSON.stringify(nextFailedNames ?? []);
							const approvedByChanged =
								JSON.stringify(target.approvedBy ?? []) !== JSON.stringify(nextApprovedBy ?? []);
							const requestedChanged =
								JSON.stringify(target.requestedReviewers ?? []) !== JSON.stringify(nextRequestedReviewers ?? []);
							const mergeChanged =
								target.mergeable !== pr.mergeable ||
								target.mergeStateStatus !== pr.mergeStateStatus ||
								target.reviewDecision !== pr.reviewDecision ||
								approvedByChanged ||
								requestedChanged;
							const labelsChanged = JSON.stringify(target.labels ?? []) !== JSON.stringify(nextLabels ?? []);
							const prevCommentCount = target.commentCount;
							const commentCountChanged = pr.commentCount !== undefined && pr.commentCount !== prevCommentCount;
							const newCommentDelta =
								pr.commentCount !== undefined && prevCommentCount !== undefined && pr.commentCount > prevCommentCount
									? pr.commentCount - prevCommentCount
									: 0;
							const metadataChanged =
								target.title !== pr.title ||
								target.baseRef !== pr.baseRefName ||
								target.headRef !== pr.headRefName ||
								target.headSha !== pr.headRefOid ||
								target.isDraft !== pr.isDraft ||
								(pr.createdAt !== undefined && target.createdAt !== pr.createdAt) ||
								target.updatedAt !== pr.updatedAt ||
								target.url !== pr.url ||
								ciChanged ||
								mergeChanged ||
								labelsChanged ||
								commentCountChanged;
							if (!metadataChanged) return;
							const ciFlippedToFail = target.ciOverall !== "fail" && pr.ciOverall === "fail";
							const ciFlippedToPass = target.ciOverall === "pending" && pr.ciOverall === "pass";
							const prevApprovers = new Set((target.approvedBy ?? []).map((u) => u.toLowerCase()));
							const newApprovers = (nextApprovedBy ?? []).filter((u) => !prevApprovers.has(u.toLowerCase()));
							const newlyApprovedWithoutLogins =
								newApprovers.length === 0 &&
								target.reviewDecision !== "APPROVED" &&
								pr.reviewDecision === "APPROVED";
							const normViewer = viewerLogin?.toLowerCase();
							const wasViewerRequested = Boolean(
								normViewer && (target.requestedReviewers ?? []).some((u) => u.toLowerCase() === normViewer),
							);
							const isNowViewerRequested = Boolean(
								normViewer && (nextRequestedReviewers ?? []).some((u) => u.toLowerCase() === normViewer),
							);
							const newlyRequestedViewer = !wasViewerRequested && isNowViewerRequested;
							await runtime.commit(async (tx) => {
								const reg = await tx.doc(ShepherdRegistryDoc);
								const tracked = reg.prs[prKey];
								if (!tracked) return undefined;
								const prDoc = await tx.doc(PrStateDoc, tracked.conversationId);
								applyCommonMetadata(
									tracked,
									prDoc,
									pr,
									nextFailedNames,
									nextLabels,
									nextApprovedBy,
									nextRequestedReviewers,
								);
								if (pr.commentCount !== undefined) {
									if (tracked.commentCount === undefined) tracked.lastSeenCommentCount = pr.commentCount;
									tracked.commentCount = pr.commentCount;
									if (newCommentDelta > 0) {
										tracked.hasUnreadComments = true;
										prDoc.hasUnreadComments = true;
									}
								}
								return undefined;
							}, context);
							if (ciFlippedToFail) {
								options.onEvent?.(`CI failed on ${prKey}: ${(nextFailedNames ?? []).join(", ") || "check failed"}`);
							} else if (ciFlippedToPass) {
								options.onEvent?.(`CI passed on ${prKey}`);
							}
							if (newApprovers.length > 0) {
								options.onEvent?.(
									`${prKey} approved on GitHub by ${newApprovers.map((u) => `@${u}`).join(", ")}`,
								);
							} else if (newlyApprovedWithoutLogins) {
								options.onEvent?.(`${prKey} approved on GitHub`);
							}
							if (newlyRequestedViewer && viewerLogin) {
								options.onEvent?.(`Review requested from @${viewerLogin} on ${prKey}`);
							}
							if (newCommentDelta > 0) {
								options.onEvent?.(`New GitHub comment(s) on ${prKey} (+${newCommentDelta}, total ${pr.commentCount})`);
							}
						};

						// Still open, but not eligible for auto-review. Keep an already-tracked
						// PR (ready → draft) and its worktree; pick the review back up when it
						// is marked ready. Never-tracked drafts stay untracked.
						if (pr.isDraft && !options.includeDrafts) {
							if (existing) {
								const returnedToDraft = !existing.isDraft;
								await syncMetadataIfChanged(existing);
								if (returnedToDraft) {
									options.onEvent?.(`${prKey} returned to draft; pausing review until it is marked ready`);
								}
							}
							continue;
						}

						const draftPromotedToReady = Boolean(existing?.isDraft && !pr.isDraft);
						if (draftPromotedToReady) {
							options.onEvent?.(`${prKey} marked ready for review (draft → ready)`);
						}

						if (existing && existing.lastSubmittedSha === pr.headRefOid && !draftPromotedToReady) {
							await syncMetadataIfChanged(existing);
							if (
								pr.ciOverall === "fail" &&
								options.autoInvestigateCi?.(repo.ownerRepo) &&
								options.investigateCiFailure
							) {
								const ciFailSig = `${pr.headRefOid}:${[...(nextFailedNames ?? [])].sort().join(",")}`;
								if (existing.lastAutoInvestigatedCiKey !== ciFailSig) {
									if (maxConcurrent > 0 && activeWorking >= maxConcurrent) {
										deferredByConcurrency = true;
									} else {
										const activeBudget = typeof options.budget === "function" ? options.budget() : options.budget;
										const budgetCheck =
											activeBudget && options.getBudgetUsage
												? checkBudgetExceeded(
														activeBudget,
														await options.getBudgetUsage(existing.conversationId, context),
													)
												: { exceeded: false };
										if (budgetCheck.exceeded) {
											options.onEvent?.(
												`Skipped auto_investigate_ci for ${prKey}: ${budgetCheck.reason ?? "budget exceeded"}`,
											);
										} else {
											await runtime.commit(async (tx) => {
												const reg = await tx.doc(ShepherdRegistryDoc);
												const tracked = reg.prs[prKey];
												if (tracked) tracked.lastAutoInvestigatedCiKey = ciFailSig;
												return undefined;
											}, context);
											try {
												await options.investigateCiFailure(prKey, context);
												activeWorking += 1;
												options.onEvent?.(
													`Auto-investigating CI failure on ${prKey}: ${(nextFailedNames ?? []).join(", ") || "check failed"}`,
												);
											} catch (err) {
												options.onEvent?.(
													`Auto CI investigation failed for ${prKey}: ${err instanceof Error ? err.message : String(err)}`,
												);
											}
										}
									}
								}
							}
							continue;
						}

						const trackAsQueued = async (reason: string): Promise<void> => {
							if (!existing) {
								await runtime.commit(async (tx) => {
									const reg = await tx.doc(ShepherdRegistryDoc);
									if (reg.prs[prKey]) return undefined;
									const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
									const thinkingLevel = options.defaultThinkingLevel?.(repo.ownerRepo);
									await configure(tx, created.id, {
										model: options.defaultModel(repo.ownerRepo),
										...(thinkingLevel ? { thinkingLevel } : {}),
										cwd: repo.localPath,
									});
									const prDoc = await tx.doc(PrStateDoc, created.id);
									initPrDoc(prDoc, repo, prKey, pr, "", "queued");
									reg.prs[prKey] = createTrackedRef(
										repo,
										prKey,
										created.id,
										pr,
										"",
										nextFailedNames,
										nextLabels,
										nextApprovedBy,
										nextRequestedReviewers,
									);
									return undefined;
								}, context);
								options.onEvent?.(`Tracked ${prKey} as queued (${reason}); press r or run review to start`);
							} else {
								const shaMoved = existing.headSha !== pr.headRefOid;
								await syncMetadataIfChanged(existing);
								if (shaMoved) {
									await runtime.commit(async (tx) => {
										const prDoc = await tx.doc(PrStateDoc, existing.conversationId);
										prDoc.status = "queued";
										return undefined;
									}, context);
									options.onEvent?.(`Updated queued PR ${prKey} @ ${pr.headRefOid.slice(0, 8)} (${reason})`);
								}
							}
						};

						const effectiveFilters = options.filtersForRepo
							? options.filtersForRepo(repo.ownerRepo)
							: options.filters;
						const filterDecision = shouldAutoReviewPr(pr, effectiveFilters, { viewerLogin });
						if (!filterDecision.autoReview) {
							await trackAsQueued(filterDecision.reason ?? "filtered");
							continue;
						}

						const activeBudget = typeof options.budget === "function" ? options.budget() : options.budget;
						if (activeBudget && options.getBudgetUsage) {
							const budgetCheck = checkBudgetExceeded(
								activeBudget,
								await options.getBudgetUsage(existing?.conversationId, context),
							);
							if (budgetCheck.exceeded) {
								await trackAsQueued(budgetCheck.reason ?? "budget exceeded");
								continue;
							}
						}

						if (maxConcurrent > 0 && activeWorking >= maxConcurrent) {
							deferredByConcurrency = true;
							continue;
						}

						let worktreePath: string;
						try {
							worktreePath = await options.adapter.ensureWorktree({
								localRepoPath: repo.localPath,
								ownerRepo: repo.ownerRepo,
								prNumber: pr.number,
								headSha: pr.headRefOid,
								baseRef: pr.baseRefName,
								worktreesDir: options.worktreesDir,
								signal: runtime.signal,
							});
						} catch (error) {
							const errMsg = error instanceof Error ? error.message : String(error);
							lastError = `${prKey}: ${errMsg}`;
							if (isGitRemoteAuthError(errMsg)) {
								options.onEvent?.(
									`Git auth failed for ${repo.ownerRepo} (${errMsg.split("\n")[0]}). Run 'ssh-add --apple-use-keychain' (or check git remote credentials) and press 'p' to re-poll.`,
								);
								// Skip remaining PRs in this repo during this poll cycle instead of repeating failing fetches
								break;
							}
							options.onEvent?.(`Worktree setup failed for ${lastError}`);
							continue;
						}

						let conversationId: ConversationId | undefined;
						let previousSha: string | undefined;

						await runtime.commit(async (tx) => {
							const reg = await tx.doc(ShepherdRegistryDoc);
							const tracked = reg.prs[prKey];
							if (!tracked) {
								const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
								const thinkingLevel = options.defaultThinkingLevel?.(repo.ownerRepo);
								await configure(tx, created.id, {
									model: options.defaultModel(repo.ownerRepo),
									...(thinkingLevel ? { thinkingLevel } : {}),
									cwd: worktreePath,
								});
								const prDoc = await tx.doc(PrStateDoc, created.id);
								initPrDoc(prDoc, repo, prKey, pr, worktreePath, "reviewing");
								reg.prs[prKey] = createTrackedRef(
									repo,
									prKey,
									created.id,
									pr,
									worktreePath,
									nextFailedNames,
									nextLabels,
									nextApprovedBy,
									nextRequestedReviewers,
								);
								conversationId = created.id;
							} else {
								conversationId = tracked.conversationId;
								await configure(tx, conversationId, { cwd: worktreePath });
								const prDoc = await tx.doc(PrStateDoc, conversationId);
								previousSha = prDoc.lastReviewedSha;
								applyCommonMetadata(
									tracked,
									prDoc,
									pr,
									nextFailedNames,
									nextLabels,
									nextApprovedBy,
									nextRequestedReviewers,
								);
								tracked.worktreePath = worktreePath;
								prDoc.worktreePath = worktreePath;
								prDoc.status = "reviewing";
								if (pr.commentCount !== undefined) {
									tracked.commentCount = pr.commentCount;
									tracked.lastSeenCommentCount = pr.commentCount;
								}
								tracked.hasUnreadComments = false;
								prDoc.hasUnreadComments = false;
							}
							return undefined;
						}, context);

						if (!conversationId) continue;

						if (existing && options.dismissStaleApproval) {
							const dismissed = await options
								.dismissStaleApproval(
									conversationId,
									draftPromotedToReady
										? "PR was promoted from Draft to Ready for Review. Re-reviewing for merge readiness."
										: `Superseded: PR HEAD moved to ${pr.headRefOid.slice(0, 8)}. Re-reviewing latest commit.`,
									context,
								)
								.catch(() => false);
							if (dismissed) {
								options.onEvent?.(
									draftPromotedToReady
										? `Dismissed draft approval on ${prKey} (promoted draft → ready)`
										: `Dismissed stale approval on ${prKey} for new commit ${pr.headRefOid.slice(0, 8)}`,
								);
							}
						}

						const conv = await runtime.conversation(conversationId, context);
						if (!conv) continue;

						const prompt = buildReviewPrompt({
							ownerRepo: repo.ownerRepo,
							number: pr.number,
							title: pr.title,
							author: pr.author,
							baseRef: pr.baseRefName,
							headRef: pr.headRefName,
							headSha: pr.headRefOid,
							previousSha,
							postComments: options.postComments ? options.postComments(repo.ownerRepo) : false,
							viewerLogin,
							...(draftPromotedToReady ? { draftPromotedToReady: true } : {}),
						});

						await conv.submit(
							{
								type: "input",
								content: prompt,
								requestId: draftPromotedToReady
									? `review:${prKey}:${pr.headRefOid}:ready`
									: `review:${prKey}:${pr.headRefOid}`,
								whenBusy: "followUp",
							},
							context,
						);

						await runtime.commit(async (tx) => {
							const reg = await tx.doc(ShepherdRegistryDoc);
							const tracked = reg.prs[prKey];
							if (tracked) tracked.lastSubmittedSha = pr.headRefOid;
							return undefined;
						}, context);

						activeWorking += 1;
						options.onEvent?.(`Queued review for ${prKey} @ ${pr.headRefOid.slice(0, 8)} (${pr.title})`);
					}
				}

				const nextSleepMs = deferredByConcurrency
					? Math.min(options.pollIntervalMs, 15_000)
					: options.pollIntervalMs;

				await runtime.commit(async (tx) => {
					const reg = await tx.doc(ShepherdRegistryDoc);
					reg.pollCycle += 1;
					reg.lastPollAt = runtime.now();
					reg.lastPollError = lastError;
					return {
						status: "sleeping",
						until: runtime.now() + nextSleepMs,
						signals: [PollNowSignal.key(pollSignalKey(reg.pollCycle))],
						checkpoint: { phase: "poll" },
					};
				}, context);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
}

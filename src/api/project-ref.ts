import type { Project, ProjectSummary } from '../gen/agentcompose/v2/agentcompose_pb.js';
import { projectClient } from './client';
import { mapConcurrent } from './concurrency';

const PROJECT_FETCH_CONCURRENCY = 6;

export function projectById(projectId: string): {
  selector: { case: 'projectId'; value: string };
} {
  return { selector: { case: 'projectId', value: projectId } };
}

export function nextPageOffset(offset: number, count: number, total: number): number | undefined {
  const next = offset + count;
  return next < total ? next : undefined;
}

export async function listAllProjectSummaries(): Promise<ProjectSummary[]> {
  const summaries: ProjectSummary[] = [];
  let offset = 0;
  for (;;) {
    const page = await projectClient.listProjects({ limit: 200, offset });
    summaries.push(...page.projects);
    const next = nextPageOffset(offset, page.projects.length, page.total);
    if (next === undefined) break;
    offset = next;
  }
  return summaries;
}

/** 分页拉取全部项目并按受限并发加载完整 spec。 */
export async function listProjectsWithSpecs(): Promise<Project[]> {
  const summaries = await listAllProjectSummaries();
  const loaded = await mapConcurrent(summaries, PROJECT_FETCH_CONCURRENCY, async (summary) => {
    const response = await projectClient.getProject({ project: projectById(summary.projectId), includeSpec: true });
    return response.project;
  });
  return loaded.filter((project): project is Project => Boolean(project));
}

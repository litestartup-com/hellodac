import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scaffoldProject, type ScaffoldProject } from './scaffold.js'

const project: ScaffoldProject = {
  id: 'kb',
  name: '知识库',
  summary: '把散落的笔记变成可检索的专题库',
  giteaOrg: 'dev',
  boardId: 'kb',
  boardUrl: 'https://board.ohdsh.com',
  template: 'three-piece',
}

test('R6: the skeleton covers governance, roles, skills, cards and the loop', () => {
  const files = scaffoldProject(project)
  const paths = files.map((f) => f.path)
  for (const required of [
    'CONTEXT.md',
    'RULE.md',
    '.dac/roles/manager.md',
    '.dac/roles/worker.md',
    '.dac/roles/reviewer.md',
    '.dac/roles/ops.md',
    '.dac/skills.yaml',
    '.dac/cards.md',
    'docs/.dac/DUTY-CALL.md',
    'docs/decisions/0001-record-architecture-decisions.md',
  ]) {
    assert.ok(paths.includes(required), `${required} missing`)
  }
  // every file is create-if-missing: a re-run must never clobber project content
  assert.ok(files.every((f) => f.mode === 'create-if-missing'))
})

test('R6: the context names the project truth sources instead of restating them', () => {
  const context = scaffoldProject(project).find((f) => f.path === 'CONTEXT.md')!.content
  assert.match(context, /知识库（kb）/)
  assert.match(context, /把散落的笔记变成可检索的专题库/)
  assert.match(context, /看板 `kb`/)
  assert.match(context, /gitea `dev`/)
})

test('R6: rules state the completion bar and the role boundaries', () => {
  const rule = scaffoldProject(project).find((f) => f.path === 'RULE.md')!.content
  assert.match(rule, /什么算完成/)
  assert.match(rule, /reviewer \| 读 diff/)
  assert.match(rule, /不直接推 `main`/)
})

test('R6: the duty-call skeleton carries the same loop as the fleet rules', () => {
  const duty = scaffoldProject(project).find((f) => f.path === 'docs/.dac/DUTY-CALL.md')!.content
  assert.match(duty, /补 WIP/)
  assert.match(duty, /自动返工/)
  assert.match(duty, /停滞升级/)
  assert.match(duty, /写态势/)
})

test('R6: a project without a board url still renders', () => {
  const context = scaffoldProject({ ...project, boardUrl: null }).find((f) => f.path === 'CONTEXT.md')!.content
  assert.match(context, /\u770b\u677f `kb`/)
  assert.doesNotMatch(context, /board\.ohdsh\.com/)
})

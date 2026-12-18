import { issues, type Issue } from './contracts'

export class Fault extends Error {
  constructor(readonly issue: Issue) {
    super(issues[issue])
  }
}

export function check(condition: unknown, issue: Issue = 'invalid'): asserts condition {
  if (!condition) throw new Fault(issue)
}

export function publicIssue(error: unknown, fallback: Issue = 'storage'): Issue {
  return error instanceof Fault && Object.hasOwn(issues, error.issue) ? error.issue : fallback
}

// Steps that only read before the investigator, when it is on, looks for the cause instead.
export const searching = 3

// How the model moves through the project: what it opened, and whether it still gets anywhere.
export class Reading {
  // Every file it asked for in this task, the latest last.
  readonly visited = new Set<string>()
  // Steps without any tool since the last edit.
  empties = 0
  // Consecutive steps that only read or searched.
  looks = 0
  // Consecutive steps whose tools only re-read what is already in context.
  idle = 0
  // The last step only asked for files that its message already showed in full.
  reread = false
  // Set when a step repeated earlier ones without changing the draft. A second one stops the task.
  stalled = false
  readonly seen = new Set<string>()
  // Whether a step tried to edit files, even if the text came out identical.
  attempted = false
  // Files it tried to change without permission, one entry for each try.
  readonly refused: string[] = []
  visit(path: string) {
    this.visited.delete(path)
    this.visited.add(path)
  }
}

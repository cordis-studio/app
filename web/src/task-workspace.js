import { createContext } from 'react'

export const TaskWorkspace = createContext(null)
export const tasksPath = '/app/plugins/tasks'
const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export function taskRouteId(path) {
  if (!path?.startsWith(tasksPath + '/')) return undefined
  const id = path.slice(tasksPath.length + 1)
  return taskIdPattern.test(id) ? id : undefined
}

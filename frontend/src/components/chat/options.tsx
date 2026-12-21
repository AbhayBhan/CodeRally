import { MessageSquare, Pencil, MessageCircle, ListChecks, Eye, Zap } from 'lucide-react'

// Composer choices: what Rally does with a message, and how its changes are applied.
export const modes = [
  { value: 'review', label: 'Edit', icon: <Pencil /> },
  { value: 'chat', label: 'Chat', icon: <MessageCircle /> },
  { value: 'plan', label: 'Plan', icon: <ListChecks /> },
  { value: 'comment', label: 'Comment', icon: <MessageSquare /> },
]
export const approvals = [
  { value: 'review', label: 'Review first', icon: <Eye /> },
  { value: 'auto', label: 'Auto-apply', icon: <Zap /> },
]
export const sendKeys = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘+Enter' : 'Ctrl+Enter'

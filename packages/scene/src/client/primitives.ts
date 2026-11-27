/**
 * Host primitives, imported through one module.
 *
 * `@deepseek-ai/dsh-client-ui-primitives` lives in the web shell's frozen
 * module table, so the client bundle keeps it as a runtime `require` instead of
 * shipping a second copy of the host's button, menu, tag and icon set.
 */

export * from '@deepseek-ai/dsh-client-ui-primitives'

import {
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconCopyOutlineRegular,
  IconEllipsisOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSparkleRegular,
  IconTrashOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'

export const Icon = {
  Check: IconCheckOutlineRegular,
  ChevronRight: IconChevronRightOutlineRegular,
  Close: IconCloseOutlineRegular,
  Copy: IconCopyOutlineRegular,
  Ellipsis: IconEllipsisOutlineRegular,
  Plus: IconPlusOutlineRegular,
  Refresh: IconRefreshOutlineRegular,
  Sparkle: IconSparkleRegular,
  Trash: IconTrashOutlineRegular,
} as const

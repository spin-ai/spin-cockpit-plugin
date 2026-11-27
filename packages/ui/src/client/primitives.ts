/**
 * One import point for the host primitive library.
 *
 * `@deepseek-ai/dsh-client-ui-primitives` is part of the web shell's frozen
 * module table (`PLATFORM_MODULES`), so the client bundle keeps it as a
 * runtime `require` instead of bundling its own copy: the panel then uses the
 * same button, menu, tag and icon implementations as every shipped plugin,
 * and inherits the host theme for free.
 *
 * The `Icon` object only gives the icons we use memorable names.
 */

export * from '@deepseek-ai/dsh-client-ui-primitives'

import {
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconLayersOutlineRegular,
  IconLinkOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  IconTrashOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'

export const Icon = {
  Check: IconCheckOutlineRegular,
  ChevronRight: IconChevronRightOutlineRegular,
  Clock: IconClockOutlineRegular,
  Close: IconCloseOutlineRegular,
  Edit: IconEditOutlineRegular,
  Ellipsis: IconEllipsisOutlineRegular,
  Layers: IconLayersOutlineRegular,
  Link: IconLinkOutlineRegular,
  Plus: IconPlusOutlineRegular,
  Refresh: IconRefreshOutlineRegular,
  Search: IconSearchOutlineRegular,
  Sparkle: IconSparkleRegular,
  Trash: IconTrashOutlineRegular,
} as const

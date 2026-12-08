// The icons the file tree draws on every row, as sprite icons (see spriteIcon).
// Module-level so there is one symbol per icon: created inside a component's
// setup they would be made again for every row.
import AddCircleSvg from "~icons/solar/add-circle-linear";
import ChevronSvg from "~icons/solar/alt-arrow-right-linear";
import FileSvg from "~icons/solar/file-text-bold-duotone";
import FolderSvg from "~icons/solar/folder-bold-duotone";
import LockSvg from "~icons/solar/lock-keyhole-minimalistic-linear";
import MenuDotsSvg from "~icons/solar/menu-dots-bold";
import PeopleSvg from "~icons/solar/users-group-rounded-linear";
import { spriteIcon } from "./spriteIcon";

export const IconAddCircle = spriteIcon(AddCircleSvg);
export const IconChevron = spriteIcon(ChevronSvg);
export const IconFile = spriteIcon(FileSvg);
export const IconFolder = spriteIcon(FolderSvg);
export const IconLock = spriteIcon(LockSvg);
export const IconMenuDots = spriteIcon(MenuDotsSvg);
export const IconPeople = spriteIcon(PeopleSvg);
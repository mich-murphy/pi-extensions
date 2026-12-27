export class RefusalError extends Error {
  constructor(
    readonly reason: string,
    readonly fix: string,
  ) {
    super(reason);
  }
}

export class UnsafeFolderError extends RefusalError {
  constructor(
    readonly folder: string,
    problem: string,
    fix: string,
  ) {
    super(`${folder} ${problem}`, fix);
  }
}

export function sharedFolder(folder: string): UnsafeFolderError {
  return new UnsafeFolderError(
    folder,
    "is writable by other users",
    `Run chmod go-w ${folder}, then try again`,
  );
}

export function linkedFolder(folder: string): UnsafeFolderError {
  return new UnsafeFolderError(
    folder,
    "is a link, not a folder",
    "Use a Pi agent folder whose path has no links",
  );
}

export function foreignFolder(folder: string): UnsafeFolderError {
  return new UnsafeFolderError(
    folder,
    "belongs to another user",
    "Use a Pi agent folder inside your own home",
  );
}

export function openFolder(folder: string): UnsafeFolderError {
  return new UnsafeFolderError(
    folder,
    "is readable by other users",
    `Run chmod 700 ${folder}, then try again`,
  );
}

export function noHardLinks(folder: string): UnsafeFolderError {
  return new UnsafeFolderError(
    folder,
    "doesn't allow hard links, which setup needs",
    "Use a Pi agent folder on a file system that supports them",
  );
}

export const SETTINGS_CHANGED = (): RefusalError =>
  new RefusalError("the saved settings changed", "Open /peers again to review them");

export class SetupUnfinishedError extends RefusalError {
  constructor() {
    super("a previous setup or reset did not finish", "Choose Reset in /peers, then Setup again");
  }
}

export const SETUP_BUSY = (): RefusalError =>
  new RefusalError("another Pi is changing the setup", "Wait for it to finish, then try again");

export const SETUP_LOCK_LOST = (): RefusalError =>
  new RefusalError("the setup lock was lost", "Open /peers again to review the saved settings");

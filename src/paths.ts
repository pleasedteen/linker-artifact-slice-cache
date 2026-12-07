import path from 'node:path';
import type { LockOwner } from './types.ts';

export class CachePaths {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  get configFile(): string {
    return path.join(this.root, 'config', 'cache.json');
  }

  get artifactsDir(): string {
    return path.join(this.root, 'artifacts');
  }

  get stagingDir(): string {
    return path.join(this.root, 'staging');
  }

  get reservationsDir(): string {
    return path.join(this.root, 'state', 'reservations');
  }

  get accessDir(): string {
    return path.join(this.root, 'state', 'access');
  }

  get locksDir(): string {
    return path.join(this.root, 'locks');
  }

  artifactDir(fingerprint: string): string {
    return path.join(this.artifactsDir, fingerprint);
  }

  manifestFile(fingerprint: string): string {
    return path.join(this.artifactDir(fingerprint), 'manifest.json');
  }

  segmentsDir(fingerprint: string): string {
    return path.join(this.artifactDir(fingerprint), 'segments');
  }

  segmentDataFile(fingerprint: string, seq: number): string {
    return path.join(this.segmentsDir(fingerprint), `${String(seq).padStart(6, '0')}.dat`);
  }

  segmentMetaFile(fingerprint: string, seq: number): string {
    return path.join(this.segmentsDir(fingerprint), `${String(seq).padStart(6, '0')}.meta.json`);
  }

  accessFile(fingerprint: string, seq: number): string {
    return path.join(this.accessDir, fingerprint, `${String(seq).padStart(6, '0')}.json`);
  }

  uploadDir(uploadId: string): string {
    return path.join(this.stagingDir, uploadId);
  }

  uploadOwnerFile(uploadId: string): string {
    return path.join(this.uploadDir(uploadId), 'owner.json');
  }

  stagedDataFile(uploadId: string, seq: number): string {
    return path.join(this.uploadDir(uploadId), `${String(seq).padStart(6, '0')}.dat`);
  }

  stagedMetaFile(uploadId: string, seq: number): string {
    return path.join(this.uploadDir(uploadId), `${String(seq).padStart(6, '0')}.meta.json`);
  }

  reservationFile(uploadId: string): string {
    return path.join(this.reservationsDir, `${uploadId}.json`);
  }

  lockFile(name: string): string {
    return path.join(this.locksDir, `${name}.lock`);
  }
}

export interface LockOwnerRecord extends LockOwner {}

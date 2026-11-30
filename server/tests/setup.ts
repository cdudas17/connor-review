import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Never read or write the developer's real local issue drafts from tests.
process.env.CONNOR_REVIEW_DRAFTS_DIR = mkdtempSync(join(tmpdir(), 'connor-review-drafts-test-'));

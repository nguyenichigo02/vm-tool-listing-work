export type WizardRetentionSnapshot = {
  version: 1;
  completedAt: string;
  listings: Array<{
    id: string;
    title: string;
    publishedAt: string;
    thumbnails: Array<{ path: string; colorName: string; viewPosition: string }>;
  }>;
};

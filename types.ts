
export type AnalysisDepth = 'quick' | 'balanced' | 'thorough';

export interface GitHubFile {
  path: string;
  type: 'blob' | 'tree';
  url: string;
  sha: string;
  size?: number;
}

export interface Repository {
  url: string;
  owner: string;
  repo: string;
  branch: string;
  files: GitHubFile[];
}

export interface ChatAction {
  label: string;
  actionId: string;
  payload?: any;
}

export interface GroundingSource {
  title?: string;
  uri?: string;
}

export interface ChatMessage {
  role: 'user' | 'model' | 'system';
  content: string;
  actions?: ChatAction[];
  sources?: GroundingSource[];
  timestamp: number;
  contextSnapshot?: {
    files: string[];
    patentIncluded: boolean;
  };
}

export interface AnalysisSession {
  id: string;
  title: string;
  patentSummary: string;
  repositories: Repository[];
  chatHistory: ChatMessage[];
  selectedFiles: string[];
  lastUpdated: number;
}

export interface SuggestedRepository {
  id: number;
  full_name: string;
  description: string;
  html_url: string;
  stargazers_count: number;
}

export interface UsageMetadata {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
}

export interface GeminiResponse {
  text: string;
  usage?: UsageMetadata;
  suggestedFiles?: string[];
  groundingSources?: GroundingSource[];
}

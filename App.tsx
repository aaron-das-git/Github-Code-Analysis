
import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import type { ChatMessage, Repository, SuggestedRepository, GitHubFile, GroundingSource, AnalysisDepth, AnalysisSession } from './types';
import PatentInputForm from './components/PatentInputForm';
import FileTree from './components/FileTree';
import ChatWindow from './components/ChatWindow';
import FileViewer from './components/FileViewer';
import RepoSuggestionsModal from './components/RepoSuggestionsModal';
import HistoryModal from './components/HistoryModal';
import { SunIcon, MoonIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon, ChevronDownIcon, CpuChipIcon, CloseIcon, HistoryIcon, ActivityIcon } from './components/Icons';
import { analyzeCodeWithGemini, identifyRelevantFiles, analyzePatentClaim, generateSuggestedQuestions, generateRepoSearchQuery, extractTextFromPDF } from './services/geminiService';

type WorkflowStage = 'patent_input' | 'repo_input' | 'analysis_ready';
type Theme = 'light' | 'dark';

const App: React.FC = () => {
  // Persistence & Session State
  const [currentSessionId, setCurrentSessionId] = useState<string>(() => {
      return localStorage.getItem('last_session_id') || `session_${Date.now()}`;
  });

  const [sessionTitle, setSessionTitle] = useState('New Analysis');

  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [fileUsageHistory, setFileUsageHistory] = useState<Record<string, number>>({});
  const [fileContentsCache, setFileContentsCache] = useState<Record<string, string>>({});
  
  const [chatHistory, setChatHistory] = useState<ChatMessage[]>([]);
  const [isProcessingChat, setIsProcessingChat] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [workflowStage, setWorkflowStage] = useState<WorkflowStage>('patent_input');
  const [patentSummary, setPatentSummary] = useState('');
  const [isProcessingPatent, setIsProcessingPatent] = useState(false);
  const [suggestedQuestions, setSuggestedQuestions] = useState<string[]>([]);
  const [maxFilesToIdentify, setMaxFilesToIdentify] = useState(20);

  const [viewingFilePath, setViewingFilePath] = useState<string | null>(null);
  const [isLoadingFileContent, setIsLoadingFileContent] = useState(false);

  const [repoSuggestions, setRepoSuggestions] = useState<SuggestedRepository[]>([]);
  const [isSuggestionsModalOpen, setIsSuggestionsModalOpen] = useState(false);
  const [lastSearchTerm, setLastSearchTerm] = useState('');

  // History Modal State
  const [isHistoryModalOpen, setIsHistoryModalOpen] = useState(false);
  const [savedSessions, setSavedSessions] = useState<AnalysisSession[]>([]);

  const [analysisDepth, setAnalysisDepth] = useState<AnalysisDepth>('balanced');
  const [sessionTokenUsage, setSessionTokenUsage] = useState(0);

  // Layout states
  const [leftPanelWidth, setLeftPanelWidth] = useState(33);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [isHeaderCollapsed, setIsHeaderCollapsed] = useState(false);
  const isResizingWidth = useRef(false);

  const [theme, setTheme] = useState<Theme>(() => {
    if (typeof window !== 'undefined' && window.localStorage) {
        const storedTheme = window.localStorage.getItem('theme');
        if (storedTheme === 'light' || storedTheme === 'dark') return storedTheme;
        if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
    }
    return 'light';
  });

  // Load last session on mount
  useEffect(() => {
    const saved = localStorage.getItem('app_sessions');
    if (saved) {
        const sessions: AnalysisSession[] = JSON.parse(saved);
        setSavedSessions(sessions);
        const lastSession = sessions.find(s => s.id === currentSessionId);
        if (lastSession) {
            setSessionTitle(lastSession.title || 'New Analysis');
            setRepositories(lastSession.repositories);
            setChatHistory(lastSession.chatHistory);
            setSelectedFiles(new Set(lastSession.selectedFiles));
            setPatentSummary(lastSession.patentSummary);
            if (lastSession.patentSummary) {
                setWorkflowStage(lastSession.repositories.length > 0 ? 'analysis_ready' : 'repo_input');
            }
        }
    }
  }, []);

  // Smart Auto-Renaming Logic: Only rename if the title is still the default "New Analysis"
  useEffect(() => {
    if (sessionTitle === 'New Analysis') {
        if (repositories.length > 0) {
            setSessionTitle(`${repositories[0].owner}/${repositories[0].repo}`);
        } else if (patentSummary) {
            // Take first few words of summary
            const snippet = patentSummary.split(' ').slice(0, 4).join(' ') + '...';
            setSessionTitle(snippet.replace(/[#*`]/g, '')); // Clean markdown
        }
    }
  }, [repositories, patentSummary, sessionTitle]);

  // Sync current session to localStorage and update savedSessions
  useEffect(() => {
    const session: AnalysisSession = {
        id: currentSessionId,
        title: sessionTitle,
        patentSummary,
        repositories,
        chatHistory,
        selectedFiles: Array.from(selectedFiles),
        lastUpdated: Date.now()
    };

    const existingSessionsRaw = localStorage.getItem('app_sessions');
    let sessions: AnalysisSession[] = existingSessionsRaw ? JSON.parse(existingSessionsRaw) : [];
    const index = sessions.findIndex(s => s.id === currentSessionId);
    if (index >= 0) sessions[index] = session;
    else sessions.push(session);

    // Keep last 10
    const updatedSessions = sessions.slice(-10);
    localStorage.setItem('app_sessions', JSON.stringify(updatedSessions)); 
    localStorage.setItem('last_session_id', currentSessionId);
    
    // Update state to reflect changes in HistoryModal immediately
    setSavedSessions(updatedSessions);
  }, [repositories, chatHistory, selectedFiles, patentSummary, currentSessionId, sessionTitle]);

  useEffect(() => {
    if (theme === 'dark') {
        document.documentElement.classList.add('dark');
        localStorage.setItem('theme', 'dark');
    } else {
        document.documentElement.classList.remove('dark');
        localStorage.setItem('theme', 'light');
    }
  }, [theme]);

  const updateTokenUsage = (usage: any) => {
      if (usage && typeof usage.totalTokenCount === 'number') {
          setSessionTokenUsage(prev => prev + usage.totalTokenCount);
      }
  };

  // Calculate Context Fill (Estimate)
  const contextEstimate = useMemo(() => {
      const chatChars = chatHistory.reduce((acc, m) => acc + m.content.length, 0);
      const fileChars = Array.from(selectedFiles).reduce((acc, path) => acc + (fileContentsCache[path]?.length || 0), 0);
      const patentChars = patentSummary.length;
      
      const totalEstimatedTokens = (chatChars + fileChars + patentChars) / 4;
      const capacity = 1048576; // 1M tokens approx
      return Math.min(Math.round((totalEstimatedTokens / capacity) * 100), 100);
  }, [chatHistory, selectedFiles, fileContentsCache, patentSummary]);

  // Horizontal Resize Logic
  const handleMouseDownWidth = useCallback((e: React.MouseEvent) => {
      e.preventDefault();
      isResizingWidth.current = true;
      document.body.style.cursor = 'col-resize';
      document.addEventListener('mousemove', handleMouseMoveWidth);
      document.addEventListener('mouseup', handleMouseUpWidth);
  }, []);

  const handleMouseMoveWidth = useCallback((e: MouseEvent) => {
      if (!isResizingWidth.current) return;
      const newWidth = (e.clientX / window.innerWidth) * 100;
      if (newWidth > 15 && newWidth < 85) setLeftPanelWidth(newWidth);
  }, []);

  const handleMouseUpWidth = useCallback(() => {
      isResizingWidth.current = false;
      document.body.style.cursor = 'default';
      document.removeEventListener('mousemove', handleMouseMoveWidth);
      document.removeEventListener('mouseup', handleMouseUpWidth);
  }, []);

  const handlePatentSubmit = async (claim: string, targetOwner?: string) => {
    setError(null);
    setIsProcessingPatent(true);
    const userMsg: ChatMessage = { role: 'user', content: `Executing semantic analysis on provided patent data...`, timestamp: Date.now() };
    setChatHistory(prev => [...prev, userMsg]);

    try {
        const { text: summary, usage } = await analyzePatentClaim(claim);
        updateTokenUsage(usage);
        setPatentSummary(summary);
        const modelMsg: ChatMessage = { role: 'model', content: summary, timestamp: Date.now() };
        setChatHistory(prev => [...prev, modelMsg]);

        if (targetOwner) {
            setLastSearchTerm(targetOwner);
            setIsSuggestionsModalOpen(true);
            const searchKeywords = await generateRepoSearchQuery(summary);
            const keywordList = searchKeywords.split(' ').filter(k => k.length > 2);
            
            let resolvedOwner = targetOwner;
            let query = '';
            let items = [];

            // Step 1: Resolve the Owner Handle (Prioritize Organizations)
            if (!targetOwner.includes('/')) {
                try {
                    const userRes = await fetch(`https://api.github.com/search/users?q=${encodeURIComponent(targetOwner)}+type:org&per_page=1`);
                    const userData = await userRes.json();
                    
                    if (userData.items && userData.items.length > 0) {
                        resolvedOwner = userData.items[0].login;
                    } else {
                         const userRes2 = await fetch(`https://api.github.com/search/users?q=${encodeURIComponent(targetOwner)}&per_page=1`);
                         const userData2 = await userRes2.json();
                         if (userData2.items && userData2.items.length > 0) {
                             resolvedOwner = userData2.items[0].login;
                         }
                    }
                } catch (e) {
                    console.warn("Could not resolve specific GitHub user/org, using input as is.");
                }
            }

            // Step 2: Search with Resolved Owner (Strict)
            query = encodeURIComponent(`${searchKeywords} user:${resolvedOwner}`);
            let res = await fetch(`https://api.github.com/search/repositories?q=${query}&per_page=10`).then(r => r.json());
            items = res.items || [];

            // Step 3: Fallback (Broad) within Resolved Owner
            if (items.length === 0 && keywordList.length > 0) {
                query = encodeURIComponent(`${keywordList[0]} user:${resolvedOwner}`);
                res = await fetch(`https://api.github.com/search/repositories?q=${query}&per_page=10`).then(r => r.json());
                items = res.items || [];
            }
            
            // Step 4: Fallback to just the Top Repos for that Owner (ignore keywords)
            if (items.length === 0) {
                 query = encodeURIComponent(`user:${resolvedOwner}`);
                 res = await fetch(`https://api.github.com/search/repositories?q=${query}&sort=stars&order=desc&per_page=10`).then(r => r.json());
                 items = res.items || [];
            }

            // Step 5: Global fallback
            if (items.length === 0) {
                query = encodeURIComponent(`${targetOwner} ${keywordList.slice(0, 2).join(' ')}`);
                res = await fetch(`https://api.github.com/search/repositories?q=${query}&sort=stars&order=desc&per_page=10`).then(r => r.json());
                items = res.items || [];
            }

            setRepoSuggestions(items);
        } else {
            setWorkflowStage(repositories.length > 0 ? 'analysis_ready' : 'repo_input');
        }
    } catch (e) { setError("Failed to process patent analysis. Please check your network or try a smaller section."); } finally { setIsProcessingPatent(false); }
  };

  const handleGlobalFallbackSearch = async () => {
      if (!lastSearchTerm) return;
      setIsProcessingPatent(true);
      try {
          const query = encodeURIComponent(`${lastSearchTerm}`);
          const res = await fetch(`https://api.github.com/search/repositories?q=${query}&sort=stars&order=desc&per_page=20`);
          const data = await res.json();
          setRepoSuggestions(data.items || []);
      } catch (e) {
          setError("Global search failed. Please try adding the URL manually.");
      } finally {
          setIsProcessingPatent(false);
      }
  };

  const fetchRepoFiles = async (url: string): Promise<Repository> => {
    let owner = '', repoName = '';
    const githubMatch = url.match(/github\.com\/([^/]+)\/([^/]+)/);
    const simpleMatch = url.match(/^([^/]+)\/([^/]+)$/);
    if (githubMatch) {
        owner = githubMatch[1];
        repoName = githubMatch[2].split(/[?#]/)[0].replace(/\.git$/, '').replace(/\/$/, '');
    } else if (simpleMatch) {
        owner = simpleMatch[1];
        repoName = simpleMatch[2].split(/[?#]/)[0].replace(/\.git$/, '').replace(/\/$/, '');
    } else throw new Error("Invalid GitHub URL format");

    const repoRes = await fetch(`https://api.github.com/repos/${owner}/${repoName}`);
    if (!repoRes.ok) throw new Error("Repository not found or is private.");
    const repoInfo = await repoRes.json();
    const branch = repoInfo.default_branch || 'main';

    const treeRes = await fetch(`https://api.github.com/repos/${owner}/${repoName}/git/trees/${branch}?recursive=1`);
    const treeData = await treeRes.json();
    
    const files: GitHubFile[] = treeData.tree
        .filter((item: any) => item.type === 'blob')
        .map((item: any) => ({ path: item.path, type: 'blob', url: item.url, sha: item.sha, size: item.size }));

    return { url, owner, repo: repoName, branch, files };
  };

  const handleAddRepos = async (urls: string[]) => {
    setIsProcessingPatent(true);
    try {
        const results = await Promise.all(urls.map(url => fetchRepoFiles(url)));
        setRepositories(prev => {
            const newRepos = [...prev, ...results];
            if (patentSummary && newRepos.length > 0) setWorkflowStage('analysis_ready');
            return newRepos;
        });
    } catch (e: any) { setError(e.message); } finally { setIsProcessingPatent(false); }
  };

  const handleRemoveRepo = (url: string) => {
      setRepositories(prev => {
          const filtered = prev.filter(r => r.url !== url);
          if (filtered.length === 0 && workflowStage === 'analysis_ready') {
              setWorkflowStage('repo_input');
          }
          return filtered;
      });
      const newSelection = new Set(selectedFiles);
      selectedFiles.forEach(f => {
          if (f.includes(url.split('github.com/')[1] || '')) newSelection.delete(f);
      });
      setSelectedFiles(newSelection);
  };

  const fetchFileContent = useCallback(async (augmentedPath: string): Promise<string> => {
    if (fileContentsCache[augmentedPath]) return fileContentsCache[augmentedPath];
    const [owner, repoName, ...filePathParts] = augmentedPath.split('/');
    const repo = repositories.find(r => r.owner === owner && r.repo === repoName);
    if (!repo) throw new Error("Repo mapping lost.");
    const content = await fetch(`https://raw.githubusercontent.com/${owner}/${repoName}/${repo.branch}/${filePathParts.join('/')}`).then(r => r.text());
    setFileContentsCache(prev => ({ ...prev, [augmentedPath]: content }));
    return content;
  }, [repositories, fileContentsCache]);

  const runAnalysis = async (question: string, history: ChatMessage[]) => {
    setIsProcessingChat(true);
    const turnNumber = history.length;
    
    try {
      const activeFiles: string[] = Array.from(selectedFiles);
      const fileContents = await Promise.all(activeFiles.map(async (path: string) => ({ 
        path, 
        content: await fetchFileContent(path) 
      })));
      
      const { text, usage, suggestedFiles } = await analyzeCodeWithGemini(
        question, 
        fileContents, 
        patentSummary, 
        history, 
        analysisDepth
      );
      updateTokenUsage(usage);

      const newUsage = { ...fileUsageHistory };
      activeFiles.forEach((f: string) => { 
          newUsage[f] = turnNumber; 
      });
      setFileUsageHistory(newUsage);

      const actions = [];
      if (suggestedFiles && suggestedFiles.length > 0) {
          actions.push({ label: `Fetch Context (${suggestedFiles.length} files)`, actionId: 'expand_context', payload: suggestedFiles });
      }

      const modelResponse: ChatMessage = { role: 'model', content: text, actions, timestamp: Date.now() };
      setChatHistory(current => [...current, modelResponse]);
      setSuggestedQuestions(await generateSuggestedQuestions([...history, modelResponse]));
    } catch (e) {
      setError("Analysis engine timed out or failed. Please try a more specific question.");
    } finally {
      setIsProcessingChat(false);
    }
  };

  const handleSendMessage = async (message: string) => {
    if (!message.trim() || isProcessingChat) return;
    
    const userMsg: ChatMessage = { role: 'user', content: message, timestamp: Date.now() };
    const updatedHistory = [...chatHistory, userMsg];
    setChatHistory(updatedHistory);

    if (selectedFiles.size > 0) {
       await runAnalysis(message, updatedHistory);
    } else {
      setIsProcessingChat(true);
      try {
        const allPaths = repositories.flatMap(r => r.files.map(f => `${r.owner}/${r.repo}/${f.path}`));
        const { files, usage } = await identifyRelevantFiles(message, allPaths, patentSummary, maxFilesToIdentify, updatedHistory);
        updateTokenUsage(usage);
        
        if (files.length === 0) {
            setChatHistory(prev => [...prev, { role: 'model', content: "I couldn't automatically find relevant files for that specific query. Try selecting files manually from the tree.", timestamp: Date.now() }]);
            setIsProcessingChat(false);
        } else {
            setSelectedFiles(new Set(files));
            setChatHistory(prev => [...prev, { 
              role: 'system', 
              content: `Scanning ${files.length} relevant files. Proceed with deep analysis?`, 
              actions: [{ label: "Analyze Identified Files", actionId: "confirm_analysis", payload: message }],
              timestamp: Date.now()
            }]);
            setIsProcessingChat(false);
        }
      } catch { setIsProcessingChat(false); }
    }
  };

  const handleActionClick = useCallback(async (actionId: string, payload?: any) => {
    if (actionId === 'confirm_analysis') {
       const question = typeof payload === 'string' ? payload : (chatHistory[chatHistory.length - 1]?.content || "");
       await runAnalysis(question, chatHistory);
    } else if (actionId === 'expand_context' && payload) {
        const newFiles = new Set(selectedFiles);
        payload.forEach((f: string) => {
            const fullPath = repositories.flatMap(r => r.files.map(file => `${r.owner}/${r.repo}/${file.path}`)).find(p => p.endsWith(f));
            if (fullPath) newFiles.add(fullPath);
        });
        setSelectedFiles(newFiles);
        handleSendMessage("Incorporating requested files into the workspace...");
    }
  }, [selectedFiles, patentSummary, chatHistory, fetchFileContent, analysisDepth, repositories, fileUsageHistory]);

  const handlePruneStaleFiles = () => {
      const turnThreshold = chatHistory.length - 10;
      const newFiles = new Set(selectedFiles);
      let prunedCount = 0;
      
      selectedFiles.forEach(f => {
          if ((fileUsageHistory[f] || 0) < turnThreshold) {
              newFiles.delete(f);
              prunedCount++;
          }
      });
      
      setSelectedFiles(newFiles);
      if (prunedCount > 0) {
          setChatHistory(prev => [...prev, { role: 'system', content: `Optimized workspace. Removed ${prunedCount} files not referenced in the last 10 turns.`, timestamp: Date.now() }]);
      }
  };

  const handleLoadSession = (session: AnalysisSession) => {
      setCurrentSessionId(session.id);
      setSessionTitle(session.title || 'New Analysis');
      setRepositories(session.repositories);
      setChatHistory(session.chatHistory);
      setSelectedFiles(new Set(session.selectedFiles));
      setPatentSummary(session.patentSummary);
      setWorkflowStage(session.patentSummary ? (session.repositories.length > 0 ? 'analysis_ready' : 'repo_input') : 'patent_input');
  };

  const handleDeleteSession = (sessionId: string) => {
      const updatedSessions = savedSessions.filter(s => s.id !== sessionId);
      setSavedSessions(updatedSessions);
      localStorage.setItem('app_sessions', JSON.stringify(updatedSessions));
      
      if (sessionId === currentSessionId) {
          createNewSession();
      }
  };

  const createNewSession = () => {
      setCurrentSessionId(`session_${Date.now()}`);
      setSessionTitle('New Analysis');
      setRepositories([]);
      setChatHistory([]);
      setSelectedFiles(new Set());
      setPatentSummary('');
      setWorkflowStage('patent_input');
  }

  const handleFileView = async (path: string) => {
      setIsLoadingFileContent(true);
      setViewingFilePath(path);
      try {
          await fetchFileContent(path);
      } finally {
          setIsLoadingFileContent(false);
      }
  };

  return (
    <div className="flex flex-col h-screen bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans relative">
      {/* Floating Header Toggle Button when Header is Collapsed */}
      {isHeaderCollapsed && (
        <button 
          onClick={() => setIsHeaderCollapsed(false)}
          className="fixed top-0 left-1/2 -translate-x-1/2 bg-white dark:bg-slate-900 border border-t-0 border-slate-200 dark:border-slate-800 rounded-b-lg p-1.5 shadow-md z-50 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
          title="Show Header"
        >
          <ChevronDownIcon className="w-4 h-4 text-slate-500" />
        </button>
      )}

      <header className={`flex-shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 flex justify-between items-center shadow-sm z-20 transition-all duration-300 ${isHeaderCollapsed ? 'h-0 overflow-hidden border-b-0 opacity-0' : 'h-16 opacity-100'}`}>
        <div className="flex items-center gap-3">
             <button onClick={() => setIsSidebarCollapsed(!isSidebarCollapsed)} className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors">
                {isSidebarCollapsed ? <ChevronRightIcon className="w-5 h-5"/> : <ChevronLeftIcon className="w-5 h-5"/>}
             </button>
            <div className="flex flex-col">
                 <h1 className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-widest leading-tight">Gemini Code & Patent</h1>
                 <input 
                    value={sessionTitle} 
                    onChange={(e) => setSessionTitle(e.target.value)} 
                    className="text-lg font-bold tracking-tight bg-transparent outline-none hover:text-sky-600 focus:text-sky-600 transition-colors placeholder-slate-300 w-full min-w-[200px]"
                    placeholder="Name this analysis..."
                 />
            </div>
        </div>

        <div className="flex items-center gap-4">
            {/* Context Usage Meter */}
            <div className="hidden lg:flex flex-col items-end gap-1 px-4 border-r border-slate-200 dark:border-slate-800">
                <div className="flex items-center gap-1.5">
                    <span className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">Context Capacity</span>
                    <ActivityIcon className={`w-3 h-3 ${contextEstimate > 70 ? 'text-amber-500 animate-pulse' : 'text-sky-500'}`} />
                </div>
                <div className="w-32 h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden border border-slate-200 dark:border-slate-700">
                    <div 
                        className={`h-full transition-all duration-1000 ${contextEstimate > 80 ? 'bg-red-500' : contextEstimate > 50 ? 'bg-amber-500' : 'bg-sky-500'}`} 
                        style={{ width: `${Math.max(contextEstimate, 2)}%` }} 
                    />
                </div>
            </div>

            <button 
                onClick={() => setIsHistoryModalOpen(true)}
                className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-400 hover:text-sky-500 transition-all relative" 
                title="Analysis History"
            >
                <HistoryIcon className="w-5 h-5" />
                {savedSessions.length > 1 && (
                    <span className="absolute top-1.5 right-1.5 w-2 h-2 bg-sky-500 rounded-full ring-2 ring-white dark:ring-slate-900" />
                )}
            </button>

            {chatHistory.length > 5 && selectedFiles.size > 0 && (
                <button 
                  onClick={handlePruneStaleFiles} 
                  className="group flex items-center gap-1.5 text-[10px] font-bold text-slate-500 hover:text-sky-500 bg-slate-100 dark:bg-slate-800 px-3 py-1.5 rounded-lg transition-all uppercase tracking-wider border border-slate-200 dark:border-slate-700"
                  title="Optimize memory by removing files older than 10 turns"
                >
                    <CpuChipIcon className="w-3 h-3 group-hover:rotate-12 transition-transform" />
                    Clean Memory
                </button>
            )}
            
            <div className="flex items-center gap-2 bg-slate-100 dark:bg-slate-800 p-1 rounded-lg border border-slate-200 dark:border-slate-700">
                <CpuChipIcon className="w-4 h-4 text-sky-500 ml-2" />
                <div className="flex flex-col pr-2">
                    <span className="text-[8px] font-bold text-slate-400 uppercase leading-none ml-2 mb-0.5">Analysis Depth</span>
                    <select value={analysisDepth} onChange={(e) => setAnalysisDepth(e.target.value as AnalysisDepth)} className="bg-transparent border-none text-[11px] font-bold uppercase tracking-tight focus:ring-0 cursor-pointer py-0 outline-none">
                        <option value="quick">Quick (Flash)</option>
                        <option value="balanced">Balanced (Pro)</option>
                        <option value="thorough">Thorough (Pro+)</option>
                    </select>
                </div>
            </div>
            <button onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} className="p-2 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors">
                {theme === 'dark' ? <SunIcon className="w-5 h-5" /> : <MoonIcon className="w-5 h-5" />}
            </button>
            <button onClick={() => setIsHeaderCollapsed(true)} className="p-2 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors" title="Collapse Header">
                <ChevronUpIcon className="w-5 h-5 text-slate-400" />
            </button>
        </div>
      </header>

      <main className="flex main-container flex-grow min-h-0 relative bg-slate-50 dark:bg-slate-950">
        <div 
          style={{ width: isSidebarCollapsed ? '0px' : `${leftPanelWidth}%`, opacity: isSidebarCollapsed ? 0 : 1 }} 
          className="flex-shrink-0 flex flex-col bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 transition-all duration-300 ease-in-out overflow-y-auto custom-scrollbar relative z-10"
        >
            <div className="p-5 space-y-8">
                <PatentInputForm 
                    onSubmit={handlePatentSubmit} 
                    isLoading={isProcessingPatent} 
                    onExtractFromPDF={async (data) => (await extractTextFromPDF(data)).text} 
                />
                
                <div className="flex items-center gap-4 px-4">
                    <div className="h-px bg-slate-100 dark:bg-slate-800 flex-grow" />
                    <div className="w-2 h-2 rounded-full bg-slate-200 dark:bg-slate-700" />
                    <div className="h-px bg-slate-100 dark:bg-slate-800 flex-grow" />
                </div>

                <FileTree 
                    repositories={repositories} 
                    selectedFiles={selectedFiles} 
                    onFileSelectionChange={(p, s) => { const n = new Set(selectedFiles); s ? n.add(p) : n.delete(p); setSelectedFiles(n); }} 
                    onFileView={handleFileView} 
                    activeFile={viewingFilePath} 
                    maxFilesToIdentify={maxFilesToIdentify} 
                    onMaxFilesChange={setMaxFilesToIdentify}
                    onAddRepos={handleAddRepos}
                    onRemoveRepo={handleRemoveRepo}
                    isAdding={isProcessingPatent}
                />
            </div>
        </div>

        {!isSidebarCollapsed && (
            <div 
                onMouseDown={handleMouseDownWidth} 
                className="w-4 flex-shrink-0 cursor-col-resize z-20 flex items-center justify-center -mx-2 select-none group"
            >
                <div className="h-24 w-0.5 rounded-full bg-slate-200 dark:bg-slate-700 group-hover:bg-sky-500 transition-all group-hover:w-1" />
            </div>
        )}

        <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
            <ChatWindow 
              messages={chatHistory} 
              onSendMessage={handleSendMessage} 
              onActionClick={handleActionClick} 
              onFileView={handleFileView}
              availableFiles={repositories.flatMap(r => r.files.map(f => `${r.owner}/${r.repo}/${f.path}`))}
              isLoading={isProcessingChat || isProcessingPatent} 
              workflowStage={workflowStage} 
              suggestedQuestions={suggestedQuestions} 
              onClearChat={() => {setChatHistory([]); setSessionTokenUsage(0); setSelectedFiles(new Set());}}
              activeFileCount={selectedFiles.size}
            />
        </div>
      </main>
      
      <RepoSuggestionsModal 
        isOpen={isSuggestionsModalOpen} 
        isLoading={isProcessingPatent} // Pass the loading state for modal-triggered searches
        suggestions={repoSuggestions} 
        onAddRepos={handleAddRepos} 
        onClose={() => setIsSuggestionsModalOpen(false)}
        searchTerm={lastSearchTerm}
        onSearchGlobal={handleGlobalFallbackSearch}
      />

      <HistoryModal 
        isOpen={isHistoryModalOpen} 
        sessions={savedSessions} 
        currentSessionId={currentSessionId}
        onLoadSession={handleLoadSession}
        onDeleteSession={handleDeleteSession}
        onNewSession={createNewSession}
        onClose={() => setIsHistoryModalOpen(false)}
      />

      <FileViewer 
        filePath={viewingFilePath} 
        content={viewingFilePath ? fileContentsCache[viewingFilePath] : null} 
        isLoading={isLoadingFileContent} 
        onClose={() => setViewingFilePath(null)} 
      />

      {error && <div className="fixed bottom-6 right-6 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-200 px-4 py-3 rounded-xl shadow-lg flex items-center gap-4 z-50 backdrop-blur-sm animate-in slide-in-from-bottom-4"><span className="flex-grow text-xs font-bold uppercase">{error}</span><button onClick={() => setError(null)}><CloseIcon className="w-4 h-4"/></button></div>}
    </div>
  );
};

export default App;

import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/700.css';
import '@fontsource/ibm-plex-sans-arabic/400.css';
import '@fontsource/ibm-plex-sans-arabic/500.css';
import '@fontsource/ibm-plex-sans-arabic/600.css';
import '@fontsource/ibm-plex-sans-arabic/700.css';
import './styles.css';
import { createRoot } from 'react-dom/client';
import { App } from './App';

// No StrictMode: its double-run of effects in development would create every
// credit offer twice, and each offer is a stored, audited decision.
createRoot(document.getElementById('root')!).render(<App />);

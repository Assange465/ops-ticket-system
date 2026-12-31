import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createBrowserRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { App } from './App.tsx';
import './styles.css';
import './sheet.css';

const client = new QueryClient({
  defaultOptions: { queries: { staleTime: 10_000, retry: (n, err: any) => n < 2 && (err?.status === 0 || err?.status >= 500) } },
});
// 用数据路由，才能在离开页面前拦下来确认，见 LeaveGuard
const router = createBrowserRouter([{ path: '*', element: <App /> }]);
createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider></StrictMode>,
);

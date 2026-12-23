/**
 * 这个文件是干什么的：
 * 整站的外壳。每个页面都套在这里：网页标题、样式、登录状态，以及数据缓存。
 *
 * 你需要知道的：
 * 进页面之前会先套上你上次选的明暗，避免闪一下。这里不拉行情，也不记账。
 */

import { createRootRoute, HeadContent, Link, Outlet, Scripts } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "@/lib/auth/provider";
import { PreviewHostBridge } from "@/components/preview-host-bridge";
import { HotkeyProvider } from "@/lib/ui/hotkeys";
import { SymbolDrawer } from "@/components/screener/symbol-drawer";
import { AgentPet } from "@/components/ai-pet";
import appCss from "../styles.css?url";

const APP_NAME = "赤轨 · 策略实验台";
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});

/** 根路由：写好网页标题和样式，再把当前页面放进登录和数据缓存里。 */
export const Route = createRootRoute({
  notFoundComponent: () => (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col justify-center gap-4 p-6">
      <h1 className="text-xl font-semibold text-fg">这个页面不存在</h1>
      <p className="text-sm text-muted">地址可能有误，或入口已经调整。可回到今日行动继续查看。</p>
      <Link to="/today" className="text-brand underline">回到今日行动 →</Link>
    </main>
  ),
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: APP_NAME },
      { name: "theme-color", content: "#f6f8fa" },
      {
        name: "description",
        content: "按估值、趋势和资金给沪深京 A 股打分排序。行情有延迟，不构成投资建议。",
      },
    ],
    links: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "stylesheet", href: appCss },
      { rel: "manifest", href: "/__grok/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/__grok/icon-180.png" },
    ],
  }),
  component: () => (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{var d=document.documentElement,t=localStorage.getItem('chiheng-theme');if(t==='light'||t==='dark')d.dataset.theme=t;if(localStorage.getItem('chiheng-scheme')==='intl')d.dataset.scheme='intl';if(localStorage.getItem('chiheng-slack')==='1')d.dataset.slack='1'}catch(e){}",
          }}
        />
        <HeadContent />
      </head>
      <body>
        <PreviewHostBridge />
        <AuthProvider>
          <QueryClientProvider client={queryClient}>
            {/* 快捷键挂在比 Frame 高一层：抽屉和键位表要跨路由活着 */}
            <HotkeyProvider>
              <Outlet />
              {/* 抽屉挂在路由根：任意页面点股票名都能开，不用穿过四层 Provider */}
              <SymbolDrawer />
              {/* 小机桌宠：旁观者浮层，任意页面在场外待命（不进任何面板；主人可见） */}
              <AgentPet />
            </HotkeyProvider>
          </QueryClientProvider>
        </AuthProvider>
        <Scripts />
      </body>
    </html>
  ),
});

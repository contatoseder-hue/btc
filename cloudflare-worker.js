const ALLOWED_ORIGIN = "https://contatoseder-hue.github.io";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Asset-Admin-Code, X-Live-Trading-Code",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin"
};

const MARKETS = {
  GOLD: { symbol: "XAUUSD" },
  BTC: { symbol: "BTCUSD" },
  SILVER: { symbol: "XAGUSD" },
  NASDAQ: { symbol: "USTEC" }
};

// Yahoo Finance symbols are used only by the Multi-Timeframe Trend endpoint.
// Gold (GC=F) and silver (SI=F) are futures proxies, not the exact spot/CFD feed.
// Nasdaq uses ^NDX as a directional proxy. The original ECI, Entry, Stop, TP,
// and accuracy calculations continue to use BiQuote.
const YAHOO_MTF_SYMBOLS = {
  GOLD: "GC=F",
  BTC: "BTC-USD",
  SILVER: "SI=F",
  NASDAQ: "^NDX"
};

const HISTORY_LIMIT = 200;

// BTC alone may use a selectable ECI timeframe. Other markets remain on 15m.
// BiQuote natively supports 5m, 15m, 30m, 1h and 4h; 2h is aggregated from 1h.
const BTC_SIGNAL_INTERVALS = new Set(["5m", "15m", "30m", "1h", "2h", "4h"]);
const CANDLE_INTERVAL_MS = {
  "5m": 5 * 60 * 1000,
  "15m": 15 * 60 * 1000,
  "30m": 30 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "2h": 2 * 60 * 60 * 1000,
  "4h": 4 * 60 * 60 * 1000
};

function resolveSignalInterval(market, requested) {
  if (market !== "BTC") return "15m";
  const interval = String(requested || "15m").toLowerCase();
  return BTC_SIGNAL_INTERVALS.has(interval) ? interval : "15m";
}

// ============================================================
// MAIN WORKER
// ============================================================

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");

    if (origin !== ALLOWED_ORIGIN) {
      // Do not authorize unknown origins. The CORS header is intentionally not
      // reflected from arbitrary request input.
      return new Response(JSON.stringify({ error: "Unauthorized origin" }), {
        status: 403,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
      });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      const url = new URL(request.url);

      // Simple diagnostic endpoint: use this after publishing to verify that the
      // deployed Worker is running and that CORS is attached to the response.
      if (url.searchParams.get("health") === "1") {
        return json({ ok: true, service: "gold-eci-api", timestamp: new Date().toISOString(), btcCandleSource: "BingX public USDT-M perpetual klines (BTC-USDT)" }, 200);
      }

      // Read-only 24-hour trend panel. Public BingX USDT-M market data only;
      // this route cannot place, modify, or cancel orders.
      if (url.searchParams.get("trend24h") === "1") {
        if (request.method !== "GET") return json({ error: "Method not allowed. Use GET." }, 405);
        const market = String(url.searchParams.get("market") || "BTC").toUpperCase();
        if (!["BTC", "GOLD"].includes(market)) {
          return json({ ok: false, error: "24-hour trend data is currently available for BTC and GOLD only." }, 422);
        }
        try {
          const symbol = market === "BTC" ? "BTC-USDT" : "NCCOGOLD2USD-USDT";
          const candles = market === "BTC"
            ? await fetchBingxBtcCandles("1h", 25)
            : await fetchBingxGoldCandles("1h", 25);
          const tickerUrl = new URL("https://open-api.bingx.com/openApi/swap/v2/quote/ticker");
          tickerUrl.searchParams.set("symbol", symbol);
          const tickerResponse = await fetch(tickerUrl.toString(), {
            method: "GET", headers: { "Accept": "application/json" },
            signal: AbortSignal.timeout(8000), cf: { cacheTtl: 2, cacheEverything: true }
          });
          const tickerText = await tickerResponse.text();
          if (!tickerResponse.ok) throw new Error(`BingX ticker HTTP ${tickerResponse.status}`);
          let tickerPayload;
          try { tickerPayload = JSON.parse(tickerText); } catch (_) { throw new Error("BingX ticker returned invalid JSON"); }
          if (String(tickerPayload?.code) !== "0") throw new Error(`BingX ticker error ${tickerPayload?.code ?? "unknown"}: ${String(tickerPayload?.msg || "no message").slice(0, 120)}`);
          const tickerData = Array.isArray(tickerPayload?.data) ? tickerPayload.data[0] : tickerPayload?.data;
          const high = Number(tickerData?.highPrice ?? tickerData?.high);
          const low = Number(tickerData?.lowPrice ?? tickerData?.low);
          const last = Number(tickerData?.lastPrice ?? tickerData?.last ?? tickerData?.price);
          const now = Date.now();
          const recentCandles = candles.filter(bar => bar.time >= now - 24 * 60 * 60 * 1000);
          const usable = recentCandles.length ? recentCandles : candles.slice(-24);
          const closes = usable.map(bar => ({ time: bar.time, close: bar.close }));
          if (![high, low, last].every(value => Number.isFinite(value) && value > 0) || !closes.length) {
            throw new Error("BingX did not return usable 24-hour ticker and candle data");
          }
          return json({ ok: true, market, symbol, source: "BingX USDT-M perpetual", high, low, last,
            candles: closes, updatedAt: new Date().toISOString() }, 200);
        } catch (error) {
          return json({ ok: false, market, error: String(error?.message || "Unable to load BingX 24-hour trend data").slice(0, 240), updatedAt: new Date().toISOString() }, 502);
        }
      }

      // Read-only BingX USDT-M connection diagnostic. This endpoint ONLY sends
      // an authenticated GET request for account balance metadata; it never
      // creates, edits, or cancels orders and never returns balance amounts.
      if (url.searchParams.get("admin") === "bingx-check") {
        if (request.method !== "GET") {
          return json({ error: "Method not allowed. Use GET." }, 405);
        }
        if (!env.ASSET_ADMIN_CODE) {
          return json({ error: "Private diagnostics are not configured. Set ASSET_ADMIN_CODE." }, 503);
        }
        const suppliedCode = request.headers.get("X-Asset-Admin-Code") || "";
        if (!constantTimeEqual(suppliedCode, env.ASSET_ADMIN_CODE)) {
          return json({ error: "Unauthorized: invalid private access code." }, 401);
        }
        if (!env.BINGX_API_KEY || !env.BINGX_SECRET_KEY) {
          return json({
            ok: false,
            connected: false,
            error: "BINGX_API_KEY and/or BINGX_SECRET_KEY Worker secrets are missing."
          }, 503);
        }

        try {
          const timestamp = Date.now();
          const query = `recvWindow=5000&timestamp=${timestamp}`;
          const encoder = new TextEncoder();
          const key = await crypto.subtle.importKey(
            "raw", encoder.encode(env.BINGX_SECRET_KEY),
            { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
          );
          const signatureBytes = await crypto.subtle.sign("HMAC", key, encoder.encode(query));
          const signature = Array.from(new Uint8Array(signatureBytes))
            .map(byte => byte.toString(16).padStart(2, "0")).join("");
          const bingxUrl = `https://open-api.bingx.com/openApi/swap/v3/user/balance?${query}&signature=${signature}`;
          const bingxResponse = await fetch(bingxUrl, {
            method: "GET",
            headers: {
              "X-BX-APIKEY": env.BINGX_API_KEY,
              "X-SOURCE-KEY": "BX-AI-SKILL",
              "Accept": "application/json"
            },
            signal: AbortSignal.timeout(8000)
          });
          let payload;
          try { payload = await bingxResponse.json(); }
          catch (_) {
            return json({
              ok: false, connected: false,
              error: "BingX returned a non-JSON response.",
              httpStatus: bingxResponse.status
            }, 502);
          }

          const apiCode = payload && payload.code !== undefined ? String(payload.code) : null;
          const apiSuccess = bingxResponse.ok && (apiCode === "0");
          const balances = Array.isArray(payload?.data) ? payload.data :
            (Array.isArray(payload?.data?.balances) ? payload.data.balances : []);
          const hasUsdtRecord = balances.some(item => String(item?.asset || item?.currency || "").toUpperCase() === "USDT");

          return json({
            ok: apiSuccess,
            connected: apiSuccess,
            service: "BingX USDT-M Perpetual API",
            endpoint: "GET /openApi/swap/v3/user/balance (read-only)",
            httpStatus: bingxResponse.status,
            apiCode,
            message: typeof payload?.msg === "string" ? payload.msg.slice(0, 240) : (apiSuccess ? "Authenticated read-only request succeeded." : "BingX rejected the request."),
            balanceRecordsReturned: balances.length,
            usdtRecordFound: hasUsdtRecord,
            checkedAt: new Date().toISOString()
          }, apiSuccess ? 200 : 502);
        } catch (error) {
          const isTimeout = error?.name === "TimeoutError" || error?.name === "AbortError";
          return json({
            ok: false,
            connected: false,
            error: isTimeout ? "BingX request timed out after 8 seconds." : "Unable to complete the BingX read-only connection check.",
            checkedAt: new Date().toISOString()
          }, 502);
        }
      }

      // Supabase session verification endpoint. The dashboard sends its Supabase
      // access token as Authorization: Bearer <access_token>. This verifies the
      // token with Supabase Auth; it does not trust user IDs supplied by clients.
      if (url.searchParams.get("auth") === "supabase") {
        if (request.method !== "GET") {
          return json({ ok: false, error: "Method not allowed. Use GET." }, 405);
        }
        const authResult = await authenticateSupabaseUser(request, env);
        if (!authResult.ok) {
          return json({ ok: false, error: authResult.error }, authResult.status);
        }
        return json({
          ok: true,
          authenticated: true,
          user: { id: authResult.user.id, email: authResult.user.email || null }
        }, 200);
      }

      // LIVE TRADING: explicit, server-gated USDT-M futures order route.
      // Live execution is disabled unless LIVE_TRADING_ENABLED=true and the
      // authenticated Supabase email matches LIVE_ALLOWED_EMAIL. Only BTC-USDT
      // is enabled initially; commodity contract mapping must be independently
      // verified before GOLD/SILVER are allowed.
      if (url.searchParams.get("live") === "status" || url.searchParams.get("live") === "order" || url.searchParams.get("live") === "test-order" || url.searchParams.get("live") === "reconcile" || url.searchParams.get("live") === "manage") {
        const authResult = await authenticateSupabaseUser(request, env);
        if (!authResult.ok) return json({ ok: false, error: authResult.error }, authResult.status);
        const verifiedEmail = String(authResult.user.email || "").trim().toLowerCase();
        const allowedEmail = String(env.LIVE_ALLOWED_EMAIL || "").trim().toLowerCase();
        const ownerAllowed = !!verifiedEmail && !!allowedEmail && constantTimeEqual(verifiedEmail, allowedEmail);
        const credentialsReady = !!(env.BINGX_API_KEY && env.BINGX_SECRET_KEY);
        const serverLiveEnabled = String(env.LIVE_TRADING_ENABLED || "").toLowerCase() === "true";
        // This build implements market/limit entry, dashboard-scoped cancellation,
        // read-only position/order reconciliation, and exchange-side protective-stop
        // replacement. End-to-end exchange behavior still requires the authenticated
        // test-order check and user-side verification before LIVE_TRADING_ENABLED=true.
        const liveLifecycleReady = true;
        const liveReady = ownerAllowed && credentialsReady && serverLiveEnabled && liveLifecycleReady;

        if (url.searchParams.get("live") === "reconcile") {
          if (request.method !== "GET") return json({ ok: false, error: "Method not allowed. Use GET." }, 405);
          if (!ownerAllowed) return json({ ok: false, code: "LIVE_OWNER_NOT_AUTHORIZED", error: "This Supabase account is not authorized to read live trading status." }, 403);
          if (!credentialsReady) return json({ ok: false, code: "BINGX_CREDENTIALS_MISSING", error: "BINGX_API_KEY and BINGX_SECRET_KEY must be configured as Worker secrets." }, 503);
          try {
            const [positionResult, openOrdersResult] = await Promise.all([
              bingxSignedRequest(env, "GET", "/openApi/swap/v2/user/positions", { symbol: "BTC-USDT", recvWindow: "5000", timestamp: String(Date.now()) }),
              bingxSignedRequest(env, "GET", "/openApi/swap/v2/trade/openOrders", { symbol: "BTC-USDT", recvWindow: "5000", timestamp: String(Date.now()) })
            ]);
            if (String(positionResult?.code ?? "") !== "0" || String(openOrdersResult?.code ?? "") !== "0") {
              return json({ ok: false, code: "RECONCILIATION_FAILED", error: "BingX did not return both position and open-order data. Treat live status as unverified." }, 502);
            }
            const positionRows = Array.isArray(positionResult?.data) ? positionResult.data : (Array.isArray(positionResult?.data?.positions) ? positionResult.data.positions : []);
            const activePositions = positionRows.filter(row => Math.abs(Number(row?.positionAmt ?? row?.positionAmount ?? row?.availableAmt ?? 0)) > 0).map(row => ({
              symbol: String(row?.symbol || "BTC-USDT"),
              positionSide: String(row?.positionSide || row?.positionType || "UNKNOWN"),
              quantity: String(row?.positionAmt ?? row?.positionAmount ?? row?.availableAmt ?? "UNKNOWN"),
              entryPrice: Number.isFinite(Number(row?.avgPrice ?? row?.entryPrice)) ? Number(row?.avgPrice ?? row?.entryPrice) : null,
              markPrice: Number.isFinite(Number(row?.markPrice)) ? Number(row.markPrice) : null,
              unrealizedPnl: Number.isFinite(Number(row?.unrealizedProfit ?? row?.unrealizedPnl)) ? Number(row?.unrealizedProfit ?? row?.unrealizedPnl) : null
            }));
            const openOrders = Array.isArray(openOrdersResult?.data) ? openOrdersResult.data : (Array.isArray(openOrdersResult?.data?.orders) ? openOrdersResult.data.orders : []);
            const orderSummary = openOrders.map(row => ({
              orderId: String(row?.orderID ?? row?.orderId ?? ""),
              clientOrderId: String(row?.clientOrderId ?? ""),
              type: String(row?.type ?? "UNKNOWN"),
              side: String(row?.side ?? "UNKNOWN"),
              positionSide: String(row?.positionSide ?? "UNKNOWN"),
              stopPrice: Number.isFinite(Number(row?.stopPrice)) && Number(row?.stopPrice) > 0 ? Number(row.stopPrice) : null,
              status: String(row?.status ?? "UNKNOWN")
            }));
            return json({
              ok: true,
              symbol: "BTC-USDT",
              verifiedAt: new Date().toISOString(),
              activePositionCount: activePositions.length,
              activePositions,
              openOrderCount: orderSummary.length,
              openOrders: orderSummary,
              warning: "This is a read-only snapshot, not proof that every position has a correctly sized protective stop. Confirm the stop and target levels against the active position before relying on them."
            }, 200);
          } catch (_) {
            return json({ ok: false, code: "RECONCILIATION_FAILED", error: "Could not read current BTC position and open orders from BingX." }, 502);
          }
        }

        if (url.searchParams.get("live") === "status") {
          return json({
            ok: true,
            authenticated: true,
            ownerAllowed,
            credentialsConfigured: credentialsReady,
            liveTrading: liveReady,
            defaultState: "OFF",
            orderSubmissionAvailable: liveReady,
            liveLifecycleReady,
            supportedLiveFeatures: { marketEntry: true, limitEntry: true, limitExpiry: "dashboard-managed cancellation; Worker has no background scheduler", orderCancellation: true, positionReconciliation: true, exchangeStopReplacement: true, leverageConfiguration: true },
            supportedSymbols: ["BTC-USDT"],
            blockedSymbols: ["NCCOGOLD2USD-USDT", "SILVER"],
            message: !ownerAllowed ? "Live trading is not authorized for this signed-in account. Configure LIVE_ALLOWED_EMAIL with the verified owner email." : !credentialsReady ? "BingX API credentials are missing from Worker secrets." : !serverLiveEnabled ? "Live trading is disabled server-side." : !liveLifecycleReady ? "Live trading is locked: the complete order and position-management lifecycle has not been validated." : "Live BTC-USDT futures orders are available for the authorized account. The dashboard toggle must still be explicitly enabled.",
            checkedAt: new Date().toISOString()
          }, 200);
        }

        if (request.method !== "POST") return json({ ok: false, error: "Method not allowed. Use POST." }, 405);
        if (!ownerAllowed) return json({ ok: false, code: "LIVE_OWNER_NOT_AUTHORIZED", error: "This Supabase account is not authorized to submit live orders." }, 403);
        if (!credentialsReady) return json({ ok: false, code: "BINGX_CREDENTIALS_MISSING", error: "BINGX_API_KEY and BINGX_SECRET_KEY must be configured as Worker secrets." }, 503);
        if ((url.searchParams.get("live") === "order" || (url.searchParams.get("live") === "manage" && request.method === "POST")) && (!serverLiveEnabled || !liveLifecycleReady)) return json({ ok: false, code: "LIVE_EXECUTION_LOCKED", error: "Live order submission and management are disabled server-side. Enable LIVE_TRADING_ENABLED only after the authenticated test-order check and account verification." }, 423);

        if (url.searchParams.get("live") === "manage" && request.method === "GET") {
          try {
            const [positionResult, ordersResult] = await Promise.all([
              bingxSignedRequest(env, "GET", "/openApi/swap/v2/user/positions", { symbol: "BTC-USDT", recvWindow: "5000", timestamp: String(Date.now()) }),
              bingxSignedRequest(env, "GET", "/openApi/swap/v2/trade/openOrders", { symbol: "BTC-USDT", recvWindow: "5000", timestamp: String(Date.now()) })
            ]);
            if (String(positionResult?.code ?? "") !== "0" || String(ordersResult?.code ?? "") !== "0") return json({ ok: false, code: "LIVE_RECONCILIATION_FAILED", error: "BingX position or open-order reconciliation failed. Live entries must remain paused." }, 502);
            const positions = Array.isArray(positionResult?.data) ? positionResult.data : (Array.isArray(positionResult?.data?.positions) ? positionResult.data.positions : []);
            const orders = Array.isArray(ordersResult?.data) ? ordersResult.data : (Array.isArray(ordersResult?.data?.orders) ? ordersResult.data.orders : []);
            return json({ ok: true, symbol: "BTC-USDT", reconciledAt: new Date().toISOString(), positions: positions.filter(x => Math.abs(Number(x?.positionAmt ?? x?.positionAmount ?? x?.availableAmt ?? 0)) > 0), openOrders: orders.map(x => ({ orderId: String(x?.orderID ?? x?.orderId ?? ""), clientOrderId: x?.clientOrderId || "", symbol: x?.symbol, side: x?.side, positionSide: x?.positionSide, type: x?.type, status: x?.status, price: x?.price, stopPrice: x?.stopPrice, origQty: x?.origQty, executedQty: x?.executedQty, avgPrice: x?.avgPrice })) }, 200);
          } catch (error) { return json({ ok: false, code: "LIVE_RECONCILIATION_FAILED", error: String(error?.message || "BingX reconciliation failed").slice(0, 220) }, 502); }
        }

        let order;
        try { order = await request.json(); }
        catch (_) { return json({ ok: false, error: "Request body must be valid JSON." }, 400); }
        if (url.searchParams.get("live") === "manage") {
          if (order?.confirmLive !== true) return json({ ok: false, error: "Explicit confirmation is required for live order management." }, 400);
          if (!serverLiveEnabled) return json({ ok: false, code: "LIVE_TRADING_DISABLED_SERVER_SIDE", error: "Live order management is disabled server-side." }, 423);
          if (String(order.symbol || "").toUpperCase() !== "BTC-USDT") return json({ ok: false, code: "UNSUPPORTED_LIVE_SYMBOL", error: "Only BTC-USDT is supported." }, 400);
          const action = String(order.action || "").toLowerCase();
          try {
            if (action === "cancel-limit") {
              const orderId = String(order.orderId || "").trim();
              const clientOrderId = String(order.clientOrderId || "").trim();
              if (!orderId && !clientOrderId) return json({ ok: false, error: "A BingX order ID or client order ID is required." }, 400);
              if (
  clientOrderId &&
  !clientOrderId.startsWith("eciEntry") &&
  !clientOrderId.startsWith("eci-entry-")
) {
  return json({ ok: false, error: "Refusing to cancel an order not created by this dashboard." }, 403);
}
              const cancelParams = { symbol: "BTC-USDT", recvWindow: "5000", timestamp: String(Date.now()) };
              if (orderId) cancelParams.orderId = orderId; else cancelParams.clientOrderId = clientOrderId;
              const cancelled = await bingxSignedRequest(env, "DELETE", "/openApi/swap/v2/trade/order", cancelParams);
              if (String(cancelled?.code ?? "") !== "0") return json({ ok: false, code: "BINGX_CANCEL_FAILED", error: String(cancelled?.msg || "BingX could not confirm cancellation.").slice(0, 220) }, 502);
              return json({ ok: true, action, order: cancelled?.data || null, message: "BingX confirmed the cancellation request." }, 200);
            }
            if (action === "protect-stop") {
              const direction = String(order.direction || "").toLowerCase();
              const quantity = Number(order.quantity);
              const stopPrice = Number(order.stopPrice);
              const entryPrice = Number(order.entryPrice);
              if (!["long", "short"].includes(direction) || ![quantity, stopPrice, entryPrice].every(Number.isFinite) || quantity <= 0 || stopPrice <= 0 || entryPrice <= 0) return json({ ok: false, error: "Invalid direction, quantity, entry, or protective stop." }, 400);
              if (direction === "long" ? stopPrice <= entryPrice : stopPrice >= entryPrice) return json({ ok: false, error: "A fee-covering protective stop must be beyond entry in the profitable direction." }, 400);
              const [modeResult, positionResult, openResult] = await Promise.all([
                bingxSignedRequest(env, "GET", "/openApi/swap/v1/positionSide/dual", { recvWindow: "5000", timestamp: String(Date.now()) }),
                bingxSignedRequest(env, "GET", "/openApi/swap/v2/user/positions", { symbol: "BTC-USDT", recvWindow: "5000", timestamp: String(Date.now()) }),
                bingxSignedRequest(env, "GET", "/openApi/swap/v2/trade/openOrders", { symbol: "BTC-USDT", recvWindow: "5000", timestamp: String(Date.now()) })
              ]);
              if ([modeResult, positionResult, openResult].some(x => String(x?.code ?? "") !== "0")) return json({ ok: false, code: "PROTECTION_PRECHECK_FAILED", error: "Could not verify position mode, live position, and existing orders. Existing protection was not changed." }, 502);
              const rows = Array.isArray(positionResult?.data) ? positionResult.data : (Array.isArray(positionResult?.data?.positions) ? positionResult.data.positions : []);
              const position = rows.find(x => {
                const amt = Number(x?.positionAmt ?? x?.positionAmount ?? x?.availableAmt ?? 0);
                const ps = String(x?.positionSide || "BOTH").toUpperCase();
                return Math.abs(amt) > 0 && (direction === "long" ? (amt > 0 || ps === "LONG") : (amt < 0 || ps === "SHORT"));
              });
              if (!position) return json({ ok: false, code: "LIVE_POSITION_NOT_FOUND", error: "No matching open BingX position was found. Protective stop was not submitted." }, 409);
              const dualRaw = modeResult?.data?.dualSidePosition ?? modeResult?.data?.dualSide ?? false;
              const dual = dualRaw === true || String(dualRaw).toLowerCase() === "true" || String(dualRaw) === "1";
              const positionSide = dual ? (direction === "long" ? "LONG" : "SHORT") : "BOTH";
              const oldOrders = Array.isArray(openResult?.data) ? openResult.data : (Array.isArray(openResult?.data?.orders) ? openResult.data.orders : []);
              const tagged = oldOrders.filter(x => String(x?.clientOrderId || "").startsWith(`eci-protect-${authResult.user.id.slice(0, 6)}-`) && String(x?.type || "").toUpperCase() === "STOP_MARKET");
              const alreadyTighter = tagged.find(x => direction === "long" ? Number(x?.stopPrice) >= stopPrice : Number(x?.stopPrice) <= stopPrice);
              if (alreadyTighter) return json({ ok: true, action, unchanged: true, stopPrice: Number(alreadyTighter.stopPrice), message: "An equal or tighter dashboard protective stop is already open." }, 200);
              const closeSide = direction === "long" ? "SELL" : "BUY";
              const clientOrderId = `eci-protect-${authResult.user.id.slice(0, 6)}-${Date.now().toString(36)}`.slice(0, 40);
              const stopParams = { symbol: "BTC-USDT", side: closeSide, positionSide, type: "STOP_MARKET", quantity: String(Math.min(quantity, Math.abs(Number(position?.positionAmt ?? position?.positionAmount ?? quantity)))), stopPrice, workingType: "MARK_PRICE", closePosition: "true", recvWindow: "5000", timestamp: String(Date.now()), clientOrderId };
              const placed = await bingxSignedRequest(env, "POST", "/openApi/swap/v2/trade/order", stopParams);
              if (String(placed?.code ?? "") !== "0") return json({ ok: false, code: "PROTECTIVE_STOP_REJECTED", error: String(placed?.msg || "BingX rejected the new protective stop.").slice(0, 220), oldProtectionPreserved: true }, 502);
              // Only cancel prior dashboard-created protection after the new stop is accepted.
              const cleanup = [];
              for (const old of tagged) {
                const oldId = String(old?.orderID ?? old?.orderId ?? "");
                if (!oldId) continue;
                const c = await bingxSignedRequest(env, "DELETE", "/openApi/swap/v2/trade/order", { symbol: "BTC-USDT", orderId: oldId, recvWindow: "5000", timestamp: String(Date.now()) });
                cleanup.push({ orderId: oldId, cancelled: String(c?.code ?? "") === "0" });
              }
              return json({ ok: true, action, stopPrice, order: placed?.data || null, previousDashboardStops: cleanup, message: "New exchange-side protective stop accepted. The original entry protection was not removed." }, 200);
            }
            return json({ ok: false, error: "Unsupported live management action." }, 400);
          } catch (error) {
            return json({ ok: false, code: "LIVE_MANAGEMENT_FAILED", error: String(error?.message || "Live order management failed").slice(0, 220), existingProtectionPreserved: true }, 502);
          }
        }


        if (order?.confirmLive !== true) return json({ ok: false, error: "Explicit live-order confirmation is required." }, 400);
        if (String(order.symbol || "").toUpperCase() !== "BTC-USDT") {
          return json({ ok: false, code: "UNSUPPORTED_LIVE_SYMBOL", error: "Live orders are currently enabled only for BTC-USDT USDT-M perpetual futures. Gold and Silver remain blocked until contract specifications are verified." }, 400);
        }
        const direction = String(order.direction || "").toLowerCase();
        // Read BingX's published BTC-USDT contract rules so prices and quantity are sent at the
        // precision the exchange accepts. Fail closed if the rules cannot be read.
        const contractRules = await getBtcContractRules();
        if (!contractRules.ok) return json({ ok: false, code: "CONTRACT_RULES_UNAVAILABLE", error: contractRules.error }, 502);
        const side = direction === "long" ? "BUY" : direction === "short" ? "SELL" : "";
        const quantity = floorToDecimals(Number(order.quantity), contractRules.quantityPrecision);
        const entry = Number(order.entryPrice);
        const stop = roundToDecimals(Number(order.stopLoss), contractRules.pricePrecision);
        const takeProfit = roundToDecimals(Number(order.takeProfit), contractRules.pricePrecision);
        const requestedRiskUsd = Number(order.maxRiskUsd);
        const marginAllocationUsd = Number(order.marginAllocationUsd);
        const leverage = Number(order.leverage || 10);
        const configuredRiskCap = Number(env.LIVE_MAX_RISK_USD);
        // Initial live test is deliberately capped at $0.20 risk, even if the
        // client or an environment setting requests a larger amount.
        const maxRiskUsd = Number.isFinite(configuredRiskCap) && configuredRiskCap >= 0.01
          ? Math.min(requestedRiskUsd, configuredRiskCap, 0.20)
          : Math.min(requestedRiskUsd, 0.20);
        if (!Number.isFinite(requestedRiskUsd) || requestedRiskUsd < 0.20 ||
            !Number.isFinite(marginAllocationUsd) || marginAllocationUsd < 2 || leverage !== 9) {
          return json({ ok: false, code: "INVALID_SIZING_CONTROLS", error: "Initial test sizing requires at least $2 margin, a requested stop-risk setting of $0.20 or higher (server-capped at $0.20), and the configured 9× leverage model." }, 400);
        }
        const maxNotionalUsd = marginAllocationUsd * leverage;
        const orderType = String(order.orderType || "MARKET").toUpperCase();
        const limitPrice = roundToDecimals(Number(order.limitPrice), contractRules.pricePrecision);
        if (!["MARKET", "LIMIT"].includes(orderType)) return json({ ok: false, code: "UNSUPPORTED_ORDER_TYPE", error: "Only MARKET and LIMIT entry orders are supported." }, 400);
        if (orderType === "LIMIT" && (!Number.isFinite(limitPrice) || limitPrice <= 0)) return json({ ok: false, code: "INVALID_LIMIT_PRICE", error: "A valid positive limit price is required." }, 400);
        const riskEntry = orderType === "LIMIT" ? limitPrice : entry;
        if (!side || ![quantity, entry, stop, takeProfit, riskEntry].every(Number.isFinite) || quantity <= 0 || entry <= 0 || stop <= 0 || takeProfit <= 0) {
          return json({ ok: false, error: "Invalid direction, quantity, entry, stop-loss, or take-profit values." }, 400);
        }
        if (direction === "long" ? !(stop < riskEntry && takeProfit > riskEntry) : !(takeProfit < riskEntry && stop > riskEntry)) {
          return json({ ok: false, error: "Stop-loss and take-profit must be on the correct sides of the selected entry price." }, 400);
        }
        if (orderType === "LIMIT" && (direction === "long" ? limitPrice >= entry : limitPrice <= entry)) return json({ ok: false, code: "INVALID_LIMIT_PRICE", error: "Limit price must be on the passive side of the current entry reference." }, 400);
        const estimatedRisk = quantity * Math.abs(riskEntry - stop);
        const estimatedNotional = quantity * riskEntry;
        if (estimatedRisk > maxRiskUsd + 1e-8) return json({ ok: false, code: "RISK_CAP_EXCEEDED", error: `Estimated initial stop risk $${estimatedRisk.toFixed(2)} exceeds the selected per-trade risk limit $${maxRiskUsd.toFixed(2)}.` }, 400);
        if (estimatedNotional < 10 - 1e-8) return json({ ok: false, code: "BELOW_MINIMUM_NOTIONAL", error: `BingX requires at least 10 USDT notional per order; calculated notional is $${estimatedNotional.toFixed(2)}. The order was not submitted.` }, 400);
        if (contractRules.minQuantity > 0 && quantity < contractRules.minQuantity - 1e-12) return json({ ok: false, code: "BELOW_MINIMUM_QUANTITY", error: `BingX minimum BTC-USDT quantity is ${contractRules.minQuantity}; the order quantity after precision rounding is ${quantity}. The order was not submitted.` }, 400);
        if (contractRules.minNotionalUsd > 0 && estimatedNotional < contractRules.minNotionalUsd - 1e-8) return json({ ok: false, code: "BELOW_MINIMUM_NOTIONAL", error: `BingX minimum order value is ${contractRules.minNotionalUsd} USDT; calculated notional is $${estimatedNotional.toFixed(2)}. The order was not submitted.` }, 400);
        if (estimatedNotional > maxNotionalUsd + 1e-8) return json({ ok: false, code: "ALLOCATION_CAP_EXCEEDED", error: `Estimated notional $${estimatedNotional.toFixed(2)} exceeds the selected margin allocation × leverage ($${maxNotionalUsd.toFixed(2)}).` }, 400);
        if (Date.now() - Number(order.signalTimestamp || 0) > 120000 || Number(order.signalTimestamp || 0) > Date.now() + 5000) {
          return json({ ok: false, code: "STALE_SIGNAL", error: "Signal is missing or older than two minutes. Waiting for a fresh confirmed setup." }, 400);
        }
        const signalKey = String(order.signalTimestamp || Date.now()).replace(/[^0-9]/g, "").slice(-13);
        const clientOrderId = `eciEntry${authResult.user.id.slice(0, 6)}${direction}${signalKey}`.slice(0, 40);
        try {
          const prior = await bingxSignedRequest(env, "GET", "/openApi/swap/v2/trade/order", { symbol: "BTC-USDT", clientOrderId, recvWindow: "5000", timestamp: String(Date.now()) });
          if (String(prior?.code ?? "") === "0" && prior?.data) return json({ ok: true, duplicate: true, liveTrading: false, testOnly: false, order: prior.data, clientOrderId, message: "This signal already has a BingX order. No duplicate was submitted." }, 200);
          // Confirm available futures margin before any order request. A user-entered
          // allocation is not proof that the exchange account can fund it.
          const balanceResult = await bingxSignedRequest(env, "GET", "/openApi/swap/v3/user/balance", { recvWindow: "5000", timestamp: String(Date.now()) });
          if (String(balanceResult?.code ?? "") !== "0") return json({ ok: false, code: "BALANCE_CHECK_FAILED", error: "Could not verify available USDT futures margin. Live order blocked for safety." }, 502);
          const balanceRows = Array.isArray(balanceResult?.data) ? balanceResult.data : (Array.isArray(balanceResult?.data?.balances) ? balanceResult.data.balances : []);
          const usdtBalance = balanceRows.find(item => String(item?.asset || "").toUpperCase() === "USDT");
          const availableMargin = Number(usdtBalance?.availableMargin);
          if (!Number.isFinite(availableMargin) || availableMargin < marginAllocationUsd) return json({ ok: false, code: "INSUFFICIENT_AVAILABLE_MARGIN", error: "Available USDT futures margin is below the selected trade allocation. Reduce allocation or add margin." }, 400);

          // Do not stack or reverse a position the dashboard cannot currently
          // monitor. This version requires the user to close any existing BTC
          // futures position manually before another live signal can execute.
          const positionQuery = { symbol: "BTC-USDT", recvWindow: "5000", timestamp: String(Date.now()) };
          const positionResult = await bingxSignedRequest(env, "GET", "/openApi/swap/v2/user/positions", positionQuery);
          if (String(positionResult?.code ?? "") !== "0") return json({ ok: false, code: "POSITION_CHECK_FAILED", error: "Could not verify current BTC positions. Live order blocked for safety." }, 502);
          const positionRows = Array.isArray(positionResult?.data) ? positionResult.data : (Array.isArray(positionResult?.data?.positions) ? positionResult.data.positions : []);
          const hasOpenPosition = positionRows.some(row => Math.abs(Number(row?.positionAmt ?? row?.positionAmount ?? row?.availableAmt ?? row?.positionAmtInUSDT ?? 0)) > 0);
          if (hasOpenPosition) return json({ ok: false, code: "EXISTING_POSITION_OPEN", error: "A BTC-USDT futures position is already open. This dashboard will not add to or reverse an untracked live position." }, 409);
          const existingOrdersResult = await bingxSignedRequest(env, "GET", "/openApi/swap/v2/trade/openOrders", { symbol: "BTC-USDT", recvWindow: "5000", timestamp: String(Date.now()) });
          if (String(existingOrdersResult?.code ?? "") !== "0") return json({ ok: false, code: "OPEN_ORDER_CHECK_FAILED", error: "Could not verify existing BTC-USDT open orders. Live order blocked for safety." }, 502);
          const existingOrders = Array.isArray(existingOrdersResult?.data) ? existingOrdersResult.data : (Array.isArray(existingOrdersResult?.data?.orders) ? existingOrdersResult.data.orders : []);
          if (existingOrders.length) return json({ ok: false, code: "EXISTING_OPEN_ORDERS", error: "Existing BTC-USDT orders were found. Cancel or reconcile them in BingX before submitting a new dashboard order." }, 409);

          const modeResult = await bingxSignedRequest(env, "GET", "/openApi/swap/v1/positionSide/dual", { recvWindow: "5000", timestamp: String(Date.now()) });
          if (String(modeResult?.code ?? "") !== "0") return json({ ok: false, code: "POSITION_MODE_CHECK_FAILED", error: "Could not verify the BingX position mode. Live order blocked for safety." }, 502);
          const dualSideRaw = modeResult?.data?.dualSidePosition ?? modeResult?.data?.dualSide ?? false;
          const dualSide = dualSideRaw === true || String(dualSideRaw).toLowerCase() === "true" || String(dualSideRaw) === "1";
          // Configure the exchange leverage explicitly before a real order. The test-order
          // endpoint remains side-effect-free and therefore skips this mutation.
          if (url.searchParams.get("live") === "order") {
            const leverageResult = await bingxSignedRequest(env, "POST", "/openApi/swap/v2/trade/leverage", {
              symbol: "BTC-USDT",
              side: dualSide ? (direction === "long" ? "LONG" : "SHORT") : "BOTH",
              leverage: "9",
              recvWindow: "5000",
              timestamp: String(Date.now())
         
            });
            if (String(leverageResult?.code ?? "") !== "0") {
              return json({
                ok: false,
                code: "LEVERAGE_CONFIGURATION_FAILED",
                exchangeCode: String(leverageResult?.code ?? "missing"),
                error: String(
                  leverageResult?.msg ||
                  "BingX did not confirm 9× leverage. No entry order was submitted."
                ).slice(0, 240)
              }, 502);
            }
          }


       
          const params = {
            symbol: "BTC-USDT",
            side,
            positionSide: dualSide ? (direction === "long" ? "LONG" : "SHORT") : "BOTH",
            type: orderType,
            quantity: String(quantity),
            ...(orderType === "LIMIT" ? { price: String(limitPrice), timeInForce: "GTC" } : {}),
            recvWindow: "5000",
            timestamp: String(Date.now()),
            clientOrderId,
            stopLoss: JSON.stringify({
              type: "STOP_MARKET",
              stopPrice: Number(stop),
              workingType: "MARK_PRICE"
            }),
            takeProfit: JSON.stringify({
              type: "TAKE_PROFIT_MARKET",
              stopPrice: Number(takeProfit),
              workingType: "MARK_PRICE"
            })
          };

          const result = await bingxSignedRequest(
            env,
            "POST",
            "/openApi/swap/v2/trade/order" +
              (url.searchParams.get("live") === "test-order" ? "/test" : ""),
            params
          );

          const exchangeCode = String(result?.code ?? "");
          if (exchangeCode !== "0") {
            return json({
              ok: false,
              liveTrading: true,
              code: "BINGX_REJECTED_ORDER",
              exchangeCode,
              error: String(result?.msg || "BingX rejected the order.").slice(0, 240),
              testOnly: url.searchParams.get("live") === "test-order"
            }, 502);
          }

          let exchangeVerification = {
            checked: false,
            positionFound: false,
            stopFound: false,
            takeProfitFound: false,
            note: "Test orders do not create a position; live verification was not run."
          };

          if (url.searchParams.get("live") === "order" && orderType === "MARKET") {
            try {
              const [verifyPositions, verifyOrders] = await Promise.all([
                bingxSignedRequest(env, "GET", "/openApi/swap/v2/user/positions", {
                  symbol: "BTC-USDT",
                  recvWindow: "5000",
                  timestamp: String(Date.now())
                }),
                bingxSignedRequest(env, "GET", "/openApi/swap/v2/trade/openOrders", {
                  symbol: "BTC-USDT",
                  recvWindow: "5000",
                  timestamp: String(Date.now())
                })
              ]);

              const verifyPositionsOk =
                String(verifyPositions?.code ?? "") === "0";
              const verifyOrdersOk =
                String(verifyOrders?.code ?? "") === "0";

              if (verifyPositionsOk && verifyOrdersOk) {
                const rows = Array.isArray(verifyPositions?.data)
                  ? verifyPositions.data
                  : (
                    Array.isArray(verifyPositions?.data?.positions)
                      ? verifyPositions.data.positions
                      : []
                  );

                const matchingPosition = rows.some(row => {
                  const amount = Number(
                    row?.positionAmt ??
                    row?.positionAmount ??
                    row?.availableAmt ??
                    0
                  );
                  const sideText = String(row?.positionSide || "").toUpperCase();

                  return Math.abs(amount) > 0 &&
                    (
                      direction === "long"
                        ? (amount > 0 || sideText === "LONG")
                        : (amount < 0 || sideText === "SHORT")
                    );
                });

                const rowsOrders = Array.isArray(verifyOrders?.data)
                  ? verifyOrders.data
                  : (
                    Array.isArray(verifyOrders?.data?.orders)
                      ? verifyOrders.data.orders
                      : []
                  );

                const protectionOrders = rowsOrders.filter(row => {
                  const cid = String(row?.clientOrderId || "");
                  const type = String(row?.type || "").toUpperCase();

                  return cid === clientOrderId ||
                    [
                      "STOP_MARKET",
                      "TAKE_PROFIT_MARKET",
                      "STOP",
                      "TAKE_PROFIT"
                    ].includes(type);
                });

                const hasStop = protectionOrders.some(row =>
                  ["STOP_MARKET", "STOP"].includes(
                    String(row?.type || "").toUpperCase()
                  )
                );

                const hasTakeProfit = protectionOrders.some(row =>
                  ["TAKE_PROFIT_MARKET", "TAKE_PROFIT"].includes(
                    String(row?.type || "").toUpperCase()
                  )
                );

                exchangeVerification = {
                  checked: true,
                  positionFound: matchingPosition,
                  stopFound: hasStop,
                  takeProfitFound: hasTakeProfit,
                  protectiveOrderCount: protectionOrders.length,
                  verified: matchingPosition && hasStop && hasTakeProfit,
                  note: matchingPosition && hasStop && hasTakeProfit
                    ? "Position and stop/target orders found in BingX open-order data."
                    : "The order request was accepted, but position and/or attached protection could not be fully confirmed in the immediate follow-up check. Reconcile in BingX immediately; do not assume protection is active."
                };
              } else {
                exchangeVerification = {
                  ...exchangeVerification,
                  checked: true,
                  note: "Order accepted, but follow-up position/order queries failed. Check BingX immediately."
                };
              }
            } catch (_) {
              exchangeVerification = {
                ...exchangeVerification,
                checked: true,
                note: "Order accepted, but follow-up position/order verification failed. Check BingX immediately."
              };
            }
          }

          return json({
            ok: true,
            liveTrading: url.searchParams.get("live") === "order",
            testOnly: url.searchParams.get("live") === "test-order",
            symbol: "BTC-USDT",
            direction,
            orderType,
            limitPrice: orderType === "LIMIT" ? limitPrice : null,
            clientOrderId,
            quantity,
            estimatedRiskUsd: Number(estimatedRisk.toFixed(2)),
            selectedRiskLimitUsd: Number(maxRiskUsd.toFixed(2)),
            normalized: { quantity, stopLoss: stop, takeProfit, limitPrice: orderType === "LIMIT" ? limitPrice : null, pricePrecision: contractRules.pricePrecision, quantityPrecision: contractRules.quantityPrecision },
            marginAllocationUsd: Number(marginAllocationUsd.toFixed(2)),
            leverage,
            estimatedNotionalUsd: Number(estimatedNotional.toFixed(2)),
            order: result?.data || null,
            exchangeVerification,
            message: url.searchParams.get("live") === "test-order" ? "BingX accepted the test-order parameters. No order was created; test endpoint does not guarantee a real order will pass." : (orderType === "LIMIT" ? "BingX accepted the live limit order. It remains pending until filled or cancelled; attached SL/TP must be verified in BingX." : "BingX accepted the live market order request. Immediately verify the fill and attached SL/TP in BingX; acceptance alone does not prove protection is active."),
            checkedAt: new Date().toISOString()
          }, 200);
        } catch (error) {
          return json({ ok: false, code: "BINGX_REQUEST_FAILED", error: String(error?.message || "BingX request failed").slice(0, 240) }, 502);
        }
      }

      // Shared custom-asset registry. Public GET exposes only the asset list;
      // verification and every mutation remain protected by ASSET_ADMIN_CODE.
      // This route only registers metadata and does not alter native markets.
      if (url.searchParams.get("admin") === "assets") {
        if (!env.ASSET_REGISTRY) {
          return json({ error: "Asset registry is not configured. Bind ASSET_REGISTRY KV." }, 503);
        }
        const registryKey = "custom-assets:v1";
        const assets = await env.ASSET_REGISTRY.get(registryKey, "json") || [];

        // Anyone viewing the dashboard may read shared custom assets.
        if (request.method === "GET" && url.searchParams.get("verify") !== "1") {
          return json({ assets }, 200);
        }

        // Explicit verification and all changes require the private code.
        if (!env.ASSET_ADMIN_CODE) {
          return json({ error: "Asset administration is not configured. Set ASSET_ADMIN_CODE." }, 503);
        }
        const suppliedCode = request.headers.get("X-Asset-Admin-Code") || "";
        if (!constantTimeEqual(suppliedCode, env.ASSET_ADMIN_CODE)) {
          return json({ error: "Unauthorized: invalid private access code." }, 401);
        }
        if (request.method === "GET") {
          return json({ ok: true, verified: true, assets }, 200);
        }
        if (request.method === "POST") {
          let body;
          try { body = await request.json(); }
          catch (_) { return json({ error: "Request body must be valid JSON." }, 400); }
          const name = typeof body?.name === "string" ? body.name.trim() : "";
          const rawUrl = typeof body?.url === "string" ? body.url.trim() : "";
          if (!name || name.length > 60) return json({ error: "Asset name is required and must be 60 characters or fewer." }, 400);
          let parsedUrl;
          try { parsedUrl = new URL(rawUrl); }
          catch (_) { return json({ error: "Enter a valid market data URL." }, 400); }
          if (parsedUrl.protocol !== "https:" || parsedUrl.username || parsedUrl.password) {
            return json({ error: "Market data URL must use HTTPS and must not contain credentials." }, 400);
          }
          if (rawUrl.length > 2048) return json({ error: "Market data URL is too long." }, 400);
          if (assets.some(item => item.name.toLowerCase() === name.toLowerCase() || item.url === parsedUrl.href)) {
            return json({ error: "An asset with this name or URL is already registered." }, 409);
          }
          const asset = { id: crypto.randomUUID(), name, url: parsedUrl.href, createdAt: new Date().toISOString() };
          assets.push(asset);
          await env.ASSET_REGISTRY.put(registryKey, JSON.stringify(assets));
          return json({ ok: true, asset, assets }, 201);
        }
        if (request.method === "DELETE") {
          const id = url.searchParams.get("id") || "";
          if (!id) return json({ error: "Asset id is required." }, 400);
          const nextAssets = assets.filter(item => item.id !== id);
          if (nextAssets.length === assets.length) return json({ error: "Asset not found." }, 404);
          await env.ASSET_REGISTRY.put(registryKey, JSON.stringify(nextAssets));
          return json({ ok: true, assets: nextAssets }, 200);
        }
        return json({ error: "Method not allowed." }, 405);
      }

      const market = (url.searchParams.get("market") || "GOLD").toUpperCase();
      let customAsset = null;
      if (market.startsWith("CUSTOM:")) {
        if (!env.ASSET_REGISTRY) return json({ error: "ASSET_REGISTRY KV binding is missing" }, 503);
        const requestedId = market.slice("CUSTOM:".length).toLowerCase();
        const registeredAssets = await env.ASSET_REGISTRY.get("custom-assets:v1", "json") || [];
        customAsset = registeredAssets.find(item => String(item.id).toLowerCase() === requestedId) || null;
        if (!customAsset) return json({ error: "Custom asset is not registered" }, 404);
        if (!isSupportedCustomAsset(customAsset)) {
          return json({ error: "Unsupported custom asset source. Use a Binance Spot Kline URL, a Yahoo Finance chart URL, a Kraken public Ticker URL (api.kraken.com/0/public/Ticker?pair=...), or name the asset OIL/USD / WTI Crude Oil to use Yahoo Finance CL=F." }, 422);
        }
      } else if (!MARKETS[market]) {
        return json({ error: "Invalid market", allowedMarkets: Object.keys(MARKETS) }, 400);
      }

      // Candle history is shared by the chart, MTF panel and ECI calculation.
      if (url.searchParams.get("candles") === "1") {
        const interval = (url.searchParams.get("interval") || "15m").toLowerCase();
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 500, 50), 1000);
        const bars = customAsset
          ? await fetchCustomCandles(customAsset, interval, limit)
          : market === "BTC"
            ? await fetchBingxBtcCandles(interval, limit)
            : market === "GOLD"
              ? await fetchBingxGoldCandles(interval, limit)
              : await fetchMtfYahooCandles(market, interval);
        const source = customAsset
          ? customAssetSourceLabel(customAsset)
          : market === "BTC"
            ? "BingX public USDT-M perpetual klines (BTC-USDT; read-only)"
            : market === "GOLD"
              ? "BingX public klines (NCCOGOLD2USD-USDT; read-only; USD quote)"
              : "Yahoo Finance chart history";
        return json({ market, interval, source, bars }, 200);
      }

      // The independent live-price request uses the same validated custom source.
      if (url.searchParams.get("price") === "1" && customAsset) {
        const price = await fetchCustomPrice(customAsset);
        return json({ market, price, priceSource: customAssetSourceLabel(customAsset), live: price !== null }, 200);
      }

      if (!env.SIGNAL_STATE) {
        throw new Error("SIGNAL_STATE KV binding is missing");
      }

      const signalInterval = customAsset ? "15m" : resolveSignalInterval(market, url.searchParams.get("signalInterval"));
      const result = await calculateMarket(market, env, signalInterval, customAsset);
      return json(result, 200);
    } catch (error) {
      return json({
        error: "Worker calculation failed",
        message: error?.message || String(error)
      }, 500);
    }
  }
};

// ============================================================
// CUSTOM ASSETS: Binance Spot, Kraken public API, or Yahoo Finance chart history
// ============================================================

const BINANCE_INTERVALS = new Set(["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h", "1d"]);

function isOilCustomAsset(asset) {
  const name = String(asset?.name || "").trim().toLowerCase();
  return /(^|[^a-z])(oil|wti|brent|crude)([^a-z]|$)/i.test(name);
}

function isSupportedYahooChartUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && ["query1.finance.yahoo.com", "query2.finance.yahoo.com"].includes(parsed.hostname) && /^\/v8\/finance\/chart\//.test(parsed.pathname);
  } catch (_) { return false; }
}

function isSupportedKrakenTickerUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && parsed.hostname === "api.kraken.com" && parsed.pathname === "/0/public/Ticker" && !!parsed.searchParams.get("pair");
  } catch (_) { return false; }
}

function getKrakenPair(asset) {
  if (!isSupportedKrakenTickerUrl(asset?.url)) return null;
  return new URL(asset.url).searchParams.get("pair");
}

function isKrakenCustomAsset(asset) {
  return !!getKrakenPair(asset);
}

function isSupportedCustomAsset(asset) {
  return !!asset && (isOilCustomAsset(asset) || isSupportedBinanceKlineUrl(asset.url) || isSupportedYahooChartUrl(asset.url) || isSupportedKrakenTickerUrl(asset.url));
}

function getCustomYahooSymbol(asset) {
  if (isOilCustomAsset(asset)) {
    const name = String(asset.name || "").toLowerCase();
    return name.includes("brent") ? "BZ=F" : "CL=F"; // OIL/USD defaults to WTI crude futures.
  }
  if (isSupportedYahooChartUrl(asset?.url)) {
    const parsed = new URL(asset.url);
    return decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() || "");
  }
  return null;
}

function isYahooCustomAsset(asset) {
  return !!getCustomYahooSymbol(asset);
}

function customAssetSourceLabel(asset) {
  if (isYahooCustomAsset(asset)) return `Yahoo Finance ${getCustomYahooSymbol(asset)} futures`;
  if (isKrakenCustomAsset(asset)) return `Kraken ${getKrakenPair(asset)}`;
  return "Binance Spot";
}

async function fetchCustomCandles(asset, interval = "15m", limit = 500, markClosed = false) {
  if (isYahooCustomAsset(asset)) return await fetchCustomYahooCandles(getCustomYahooSymbol(asset), interval, limit);
  if (isKrakenCustomAsset(asset)) return await fetchCustomKrakenCandles(getKrakenPair(asset), interval, limit);
  return await fetchCustomBinanceCandles(asset.url, interval, limit, markClosed);
}

async function fetchCustomPrice(asset) {
  if (isYahooCustomAsset(asset)) return await fetchCustomYahooPrice(getCustomYahooSymbol(asset));
  if (isKrakenCustomAsset(asset)) return await fetchCustomKrakenPrice(getKrakenPair(asset));
  return await fetchCustomBinancePrice(asset.url);
}

const KRAKEN_INTERVAL_MINUTES = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60, "4h": 240, "1d": 1440 };

async function fetchCustomKrakenCandles(pair, interval = "15m", limit = 500) {
  const minutes = KRAKEN_INTERVAL_MINUTES[interval];
  if (!minutes) throw new Error(`Kraken custom-asset candles support ${Object.keys(KRAKEN_INTERVAL_MINUTES).join(", ")}; received ${interval}`);
  // Kraken returns at most 720 OHLC entries. Keep enough history for the dashboard while respecting that limit.
  const endpoint = new URL("https://api.kraken.com/0/public/OHLC");
  endpoint.searchParams.set("pair", pair);
  endpoint.searchParams.set("interval", String(minutes));
  const response = await fetch(endpoint.toString(), { headers: { "Accept": "application/json" }, cf: { cacheTtl: 5, cacheEverything: true } });
  if (!response.ok) throw new Error(`Kraken OHLC HTTP ${response.status}`);
  const payload = await response.json();
  if (Array.isArray(payload?.error) && payload.error.length) throw new Error(`Kraken OHLC error: ${payload.error.join(", ")}`);
  const result = payload?.result;
  if (!result || typeof result !== "object") throw new Error("Kraken returned an unexpected OHLC response");
  const resultKey = Object.keys(result).find(key => key !== "last");
  const rows = resultKey ? result[resultKey] : null;
  if (!Array.isArray(rows)) throw new Error(`Kraken returned no OHLC history for ${pair}`);
  const intervalMs = minutes * 60000;
  const now = Date.now();
  const bars = rows.map((row, index) => {
    if (!Array.isArray(row) || row.length < 8) return null;
    const time = Number(row[0]) * 1000;
    const [open, high, low, close] = row.slice(1, 5).map(Number);
    const volume = Number(row[6]) || 0;
    if (!Number.isFinite(time) || ![open, high, low, close].every(value => Number.isFinite(value) && value > 0) || high < low) return null;
    // Kraken documents the last OHLC row as the current, not-yet-committed candle.
    const isLast = index === rows.length - 1;
    const closed = !isLast && time + intervalMs <= now + 5000;
    return { time, open, high, low, close, volume, closed, isOpen: !closed };
  }).filter(Boolean).sort((a, b) => a.time - b.time);
  if (!bars.length) throw new Error(`Kraken returned zero usable ${interval} candles for ${pair}`);
  return bars.slice(-Math.min(Math.max(Number(limit) || 500, 50), 720));
}

async function fetchCustomKrakenPrice(pair) {
  const endpoint = new URL("https://api.kraken.com/0/public/Ticker");
  endpoint.searchParams.set("pair", pair);
  const response = await fetch(endpoint.toString(), { headers: { "Accept": "application/json" }, cf: { cacheTtl: 2, cacheEverything: true } });
  if (!response.ok) throw new Error(`Kraken Ticker HTTP ${response.status}`);
  const payload = await response.json();
  if (Array.isArray(payload?.error) && payload.error.length) throw new Error(`Kraken Ticker error: ${payload.error.join(", ")}`);
  const result = payload?.result;
  const key = result && typeof result === "object" ? Object.keys(result)[0] : null;
  const price = Number(key ? result[key]?.c?.[0] : NaN);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`Kraken returned no valid current price for ${pair}`);
  return price;
}

async function fetchCustomYahooCandles(symbol, interval = "15m", limit = 500) {
  if (!["5m", "15m"].includes(interval)) throw new Error(`Yahoo custom-asset candles support 5m and 15m only; received ${interval}`);
  const query = new URLSearchParams({ range: "60d", interval, includePrePost: "true" });
  const endpoint = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`;
  const response = await fetch(endpoint, { headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" }, cf: { cacheTtl: 10, cacheEverything: true } });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 180);
    throw new Error(`Yahoo Finance candles HTTP ${response.status} for ${symbol}${detail ? `: ${detail}` : ""}`);
  }
  const payload = await response.json();
  const chartError = payload?.chart?.error;
  if (chartError) throw new Error(`Yahoo Finance error for ${symbol}: ${chartError.description || chartError.code || "unknown error"}`);
  const result = payload?.chart?.result?.[0];
  const timestamps = result?.timestamp;
  const quote = result?.indicators?.quote?.[0];
  if (!Array.isArray(timestamps) || !quote) throw new Error(`Yahoo Finance returned no candle history for ${symbol}`);
  const intervalMs = interval === "5m" ? 300000 : 900000;
  const now = Date.now();
  const bars = [];
  for (let i = 0; i < timestamps.length; i++) {
    const raw = [quote.open?.[i], quote.high?.[i], quote.low?.[i], quote.close?.[i]];
    if (raw.some(v => v === null || v === undefined || v === "")) continue;
    const [open, high, low, close] = raw.map(Number);
    if (![open, high, low, close].every(v => Number.isFinite(v) && v > 0) || high < low) continue;
    const time = Number(timestamps[i]) * 1000;
    if (!Number.isFinite(time)) continue;
    const closed = time + intervalMs <= now + 5000;
    bars.push({ time, open, high, low, close, volume: Number(quote.volume?.[i]) || 0, closed, isOpen: !closed });
  }
  if (!bars.length) throw new Error(`Yahoo Finance returned zero usable ${interval} candles for ${symbol}`);
  return bars.sort((a, b) => a.time - b.time).slice(-Math.min(Math.max(Number(limit) || 500, 50), 1000));
}

async function fetchCustomYahooPrice(symbol) {
  const query = new URLSearchParams({ range: "1d", interval: "15m", includePrePost: "true" });
  const endpoint = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`;
  const response = await fetch(endpoint, { headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" }, cf: { cacheTtl: 5, cacheEverything: true } });
  if (!response.ok) throw new Error(`Yahoo Finance price HTTP ${response.status} for ${symbol}`);
  const payload = await response.json();
  const result = payload?.chart?.result?.[0];
  if (payload?.chart?.error) throw new Error(`Yahoo Finance price error for ${symbol}: ${payload.chart.error.description || payload.chart.error.code || "unknown error"}`);
  const metaPrice = Number(result?.meta?.regularMarketPrice);
  const closes = result?.indicators?.quote?.[0]?.close || [];
  const candlePrice = Number([...closes].reverse().find(v => v !== null && v !== undefined));
  const price = Number.isFinite(metaPrice) && metaPrice > 0 ? metaPrice : candlePrice;
  if (!Number.isFinite(price) || price <= 0) throw new Error(`Yahoo Finance returned no valid current price for ${symbol}`);
  return price;
}

function isSupportedBinanceKlineUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && parsed.hostname === "data-api.binance.vision" && parsed.pathname === "/api/v3/klines" && !!parsed.searchParams.get("symbol");
  } catch (_) { return false; }
}

function makeBinanceKlineUrl(rawUrl, interval, limit = 500) {
  if (!isSupportedBinanceKlineUrl(rawUrl)) throw new Error("Unsupported custom source. Use a Binance Spot Kline URL from data-api.binance.vision.");
  if (!BINANCE_INTERVALS.has(interval)) throw new Error(`Unsupported Binance interval: ${interval}`);
  const parsed = new URL(rawUrl);
  parsed.searchParams.set("interval", interval);
  parsed.searchParams.set("limit", String(Math.min(Math.max(Number(limit) || 500, 50), 1000)));
  return parsed.toString();
}

async function fetchCustomBinanceCandles(rawUrl, interval = "15m", limit = 500, markClosed = false) {
  const endpoint = makeBinanceKlineUrl(rawUrl, interval, limit);
  const response = await fetch(endpoint, { headers: { "Accept": "application/json" }, cf: { cacheTtl: 5, cacheEverything: true } });
  if (!response.ok) throw new Error(`Binance Spot klines HTTP ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error("Binance returned an unexpected kline response");
  const intervalMs = ({ "1m":60000, "3m":180000, "5m":300000, "15m":900000, "30m":1800000, "1h":3600000, "2h":7200000, "4h":14400000, "6h":21600000, "8h":28800000, "12h":43200000, "1d":86400000 })[interval];
  const now = Date.now();
  const bars = rows.map(row => {
    if (!Array.isArray(row) || row.length < 6) return null;
    const [time, open, high, low, close, volume, closeTime] = row;
    const values = [Number(open), Number(high), Number(low), Number(close)];
    if (!Number.isFinite(Number(time)) || !values.every(v => Number.isFinite(v) && v > 0) || values[1] < values[2]) return null;
    return { time: Number(time), open: values[0], high: values[1], low: values[2], close: values[3], volume: Number(volume) || 0, closed: Number(closeTime) < now, isOpen: Number(closeTime) >= now };
  }).filter(Boolean).sort((a,b) => a.time - b.time);
  if (!bars.length) throw new Error("Binance returned no usable custom-asset candles");
  return bars.map(bar => ({ ...bar, closed: bar.closed && bar.time + intervalMs <= now + 5000 }));
}

async function fetchCustomBinancePrice(rawUrl) {
  if (!isSupportedBinanceKlineUrl(rawUrl)) throw new Error("Unsupported custom asset source URL");
  const base = new URL(rawUrl);
  const symbol = base.searchParams.get("symbol");
  const endpoint = `https://${base.hostname}/api/v3/ticker/price?symbol=${encodeURIComponent(symbol)}`;
  const response = await fetch(endpoint, { headers: { "Accept": "application/json" }, cf: { cacheTtl: 2, cacheEverything: true } });
  if (!response.ok) throw new Error(`Binance Spot price HTTP ${response.status}`);
  const data = await response.json();
  const price = Number(data?.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error("Binance returned an invalid custom-asset price");
  return price;
}

// ============================================================
// BTC FUTURES PRICE AND CANDLE FEED (BINGX PUBLIC API)
// ============================================================

// BTC candle history for the dashboard uses BingX USDT-M perpetual futures,
// matching the BTC-USDT contract the bot is intended to trade. This is public
// market data only: it requires no API key and never sends orders.
const BINGX_BTC_INTERVALS = new Set(["1m", "5m", "15m", "30m", "1h", "2h", "4h", "1d"]);
const BINGX_BTC_INTERVAL_MS = {
  "1m": 60 * 1000,
  "5m": 5 * 60 * 1000,
  "15m": 15 * 60 * 1000,
  "30m": 30 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "2h": 2 * 60 * 60 * 1000,
  "4h": 4 * 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000
};

async function fetchBingxGoldPrice() {
  const endpoint = new URL("https://open-api.bingx.com/openApi/swap/v2/quote/price");
  endpoint.searchParams.set("symbol", "NCCOGOLD2USD-USDT");
  const response = await fetch(endpoint.toString(), {
    method: "GET",
    headers: { "Accept": "application/json" },
    signal: AbortSignal.timeout(8000),
    cf: { cacheTtl: 1, cacheEverything: true }
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`BingX GOLD price HTTP ${response.status}: ${bodyText.slice(0, 180)}`);
  }
  let payload;
  try { payload = JSON.parse(bodyText); }
  catch (_) { throw new Error("BingX GOLD price returned invalid JSON"); }
  if (String(payload?.code) !== "0") {
    throw new Error(`BingX GOLD price error ${payload?.code ?? "unknown"}: ${String(payload?.msg || "no message").slice(0, 180)}`);
  }
  const price = Number(payload?.data?.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error("BingX returned no valid NCCOGOLD2USD-USDT price");
  return price;
}

async function fetchBingxBtcPrice() {
  const endpoint = new URL("https://open-api.bingx.com/openApi/swap/v2/quote/price");
  endpoint.searchParams.set("symbol", "BTC-USDT");
  const response = await fetch(endpoint.toString(), {
    method: "GET",
    headers: { "Accept": "application/json" },
    signal: AbortSignal.timeout(8000),
    cf: { cacheTtl: 1, cacheEverything: true }
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`BingX BTC price HTTP ${response.status}: ${bodyText.slice(0, 180)}`);
  }
  let payload;
  try { payload = JSON.parse(bodyText); }
  catch (_) { throw new Error("BingX BTC price returned invalid JSON"); }
  if (String(payload?.code) !== "0") {
    throw new Error(`BingX BTC price error ${payload?.code ?? "unknown"}: ${String(payload?.msg || "no message").slice(0, 180)}`);
  }
  const price = Number(payload?.data?.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error("BingX returned no valid BTC-USDT perpetual price");
  return price;
}

async function fetchBingxGoldCandles(requestedInterval, limit = 500) {
  const interval = String(requestedInterval || "15m").toLowerCase();
  if (!BINGX_BTC_INTERVALS.has(interval)) {
    throw new Error(`Unsupported BingX GOLD candle interval: ${interval}`);
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 500, 5), 1000);
  const endpoint = new URL("https://open-api.bingx.com/openApi/swap/v3/quote/klines");
  endpoint.searchParams.set("symbol", "NCCOGOLD2USD-USDT");
  endpoint.searchParams.set("interval", interval);
  endpoint.searchParams.set("limit", String(safeLimit));

  const response = await fetch(endpoint.toString(), {
    method: "GET",
    headers: { "Accept": "application/json" },
    signal: AbortSignal.timeout(8000),
    cf: { cacheTtl: 2, cacheEverything: true }
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`BingX GOLD klines HTTP ${response.status}: ${bodyText.slice(0, 180)}`);
  }

  let payload;
  try { payload = JSON.parse(bodyText); }
  catch (_) { throw new Error("BingX GOLD klines returned invalid JSON"); }
  if (String(payload?.code) !== "0") {
    throw new Error(`BingX GOLD klines error ${payload?.code ?? "unknown"}: ${String(payload?.msg || "no message").slice(0, 180)}`);
  }
  if (!Array.isArray(payload?.data) || payload.data.length === 0) {
    throw new Error("BingX returned no NCCOGOLD2USD-USDT candles");
  }

  const now = Date.now();
  const intervalMs = BINGX_BTC_INTERVAL_MS[interval];
  const bars = payload.data.map(row => {
    const time = Number(row?.time);
    const open = Number(row?.open);
    const high = Number(row?.high);
    const low = Number(row?.low);
    const close = Number(row?.close);
    const volume = Number(row?.volume) || 0;
    if (!Number.isFinite(time) || ![open, high, low, close].every(Number.isFinite) ||
        [open, high, low, close].some(value => value <= 0) || high < low) return null;
    const closed = time + intervalMs <= now + 5000;
    return { time, openTime: new Date(time).toISOString(), open, high, low, close, volume, closed, isOpen: !closed };
  }).filter(Boolean).sort((a, b) => a.time - b.time);

  if (!bars.length) throw new Error(`BingX returned zero usable ${interval} GOLD candles`);
  return bars.slice(-safeLimit);
}

async function fetchBingxBtcCandles(requestedInterval, limit = 500) {
  const interval = String(requestedInterval || "15m").toLowerCase();
  if (!BINGX_BTC_INTERVALS.has(interval)) {
    throw new Error(`Unsupported BingX BTC candle interval: ${interval}`);
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 500, 5), 1000);
  const endpoint = new URL("https://open-api.bingx.com/openApi/swap/v3/quote/klines");
  endpoint.searchParams.set("symbol", "BTC-USDT");
  endpoint.searchParams.set("interval", interval);
  endpoint.searchParams.set("limit", String(safeLimit));

  const response = await fetch(endpoint.toString(), {
    method: "GET",
    headers: { "Accept": "application/json" },
    signal: AbortSignal.timeout(8000),
    cf: { cacheTtl: 10, cacheEverything: true }
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`BingX BTC klines HTTP ${response.status}: ${bodyText.slice(0, 180)}`);
  }

  let payload;
  try { payload = JSON.parse(bodyText); }
  catch (_) { throw new Error("BingX BTC klines returned invalid JSON"); }

  if (String(payload?.code) !== "0") {
    throw new Error(`BingX BTC klines error ${payload?.code ?? "unknown"}: ${String(payload?.msg || "no message").slice(0, 180)}`);
  }
  if (!Array.isArray(payload?.data) || payload.data.length === 0) {
    throw new Error("BingX returned no BTC-USDT perpetual candles");
  }

  const now = Date.now();
  const intervalMs = BINGX_BTC_INTERVAL_MS[interval];
  const bars = payload.data.map(row => {
    const time = Number(row?.time);
    const open = Number(row?.open);
    const high = Number(row?.high);
    const low = Number(row?.low);
    const close = Number(row?.close);
    const volume = Number(row?.volume) || 0;
    if (!Number.isFinite(time) || ![open, high, low, close].every(Number.isFinite) ||
        [open, high, low, close].some(value => value <= 0) || high < low) return null;
    const closed = time + intervalMs <= now + 5000;
    return {
      time,
      openTime: new Date(time).toISOString(),
      open, high, low, close, volume,
      closed,
      isOpen: !closed
    };
  }).filter(Boolean).sort((a, b) => Date.parse(a.openTime) - Date.parse(b.openTime));

  if (!bars.length) throw new Error(`BingX returned zero usable ${interval} BTC-USDT candles`);
  return bars.slice(-safeLimit);
}

const MTF_YAHOO_INTERVALS = {
  "1m":  { range: "7d",  sourceInterval: "1m",  sourceMinutes: 1 },
  "5m":  { range: "60d", sourceInterval: "5m",  sourceMinutes: 5 },
  "15m": { range: "60d", sourceInterval: "15m", sourceMinutes: 15 },
  "30m": { range: "60d", sourceInterval: "30m", sourceMinutes: 30 },
  "1h":  { range: "2y",  sourceInterval: "1h",  sourceMinutes: 60 },
  "2h":  { range: "2y",  sourceInterval: "1h",  sourceMinutes: 60, aggregateMinutes: 120 },
  "4h":  { range: "2y",  sourceInterval: "1h",  sourceMinutes: 60, aggregateMinutes: 240 },
  "1d":  { range: "5y",  sourceInterval: "1d",  sourceMinutes: 1440 }
};

async function fetchMtfYahooCandles(market, requestedInterval) {
  const spec = MTF_YAHOO_INTERVALS[requestedInterval];
  if (!spec) throw new Error(`Unsupported MTF interval: ${requestedInterval}`);

  const ticker = YAHOO_MTF_SYMBOLS[market];
  if (!ticker) throw new Error(`No Yahoo history symbol configured for ${market}`);

  // GOLD's Yahoo hourly history was requesting two full years for 1h, 2h,
  // and 4h views. That produces thousands of rows and can exceed the Free
  // Workers CPU budget during parsing/sorting/aggregation. Sixty days still
  // provides ample history for the dashboard's trend calculations while
  // limiting processing. Other markets retain their original ranges.
  const historyRange = market === "GOLD" &&
    ["1h", "2h", "4h"].includes(requestedInterval)
      ? "60d"
      : spec.range;

  const query = new URLSearchParams({
    range: historyRange,
    interval: spec.sourceInterval,
    includePrePost: "true"
  });
  const endpoint = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?${query}`;

  const response = await fetch(endpoint, {
    headers: {
      "Accept": "application/json",
      "User-Agent": "Mozilla/5.0"
    },
    cf: { cacheTtl: 60, cacheEverything: true }
  });

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 250);
    throw new Error(`Yahoo history HTTP ${response.status} for ${ticker} ${spec.sourceInterval}${detail ? `: ${detail}` : ""}`);
  }

  const payload = await response.json();
  const chartError = payload?.chart?.error;
  if (chartError) {
    throw new Error(`Yahoo history error for ${ticker}: ${chartError.description || chartError.code || "unknown error"}`);
  }

  const result = payload?.chart?.result?.[0];
  const timestamps = result?.timestamp;
  const quote = result?.indicators?.quote?.[0];
  if (!Array.isArray(timestamps) || !quote) {
    throw new Error(`Yahoo returned no timestamp/quote data for ${ticker} ${spec.sourceInterval}`);
  }

  const intervalMs = spec.sourceMinutes * 60 * 1000;
  const now = Date.now();
  let bars = [];

  for (let i = 0; i < timestamps.length; i++) {
    // Yahoo uses nulls for non-trading timestamps. Number(null) becomes 0,
    // which would accidentally create fake zero-price candles and distort WMA.
    const rawOpen = quote.open?.[i];
    const rawHigh = quote.high?.[i];
    const rawLow = quote.low?.[i];
    const rawClose = quote.close?.[i];
    if ([rawOpen, rawHigh, rawLow, rawClose].some(value => value === null || value === undefined || value === "")) continue;

    const open = Number(rawOpen);
    const high = Number(rawHigh);
    const low = Number(rawLow);
    const close = Number(rawClose);
    // A market candle must have positive prices and a coherent high/low range.
    if (![open, high, low, close].every(Number.isFinite)) continue;
    if ([open, high, low, close].some(value => value <= 0) || high < low) continue;

    const timeMs = Number(timestamps[i]) * 1000;
    if (!Number.isFinite(timeMs)) continue;
    bars.push({
      openTime: new Date(timeMs).toISOString(),
      open,
      high,
      low,
      close,
      volume: Number(quote.volume?.[i]) || 0,
      isOpen: timeMs + intervalMs > now + 5000
    });
  }

  bars.sort((a, b) => Date.parse(a.openTime) - Date.parse(b.openTime));
  if (!bars.length) {
    throw new Error(`Yahoo returned zero usable candles for ${ticker} (${requestedInterval})`);
  }

  if (spec.aggregateMinutes) {
    bars = aggregateMtfYahooCandles(bars, spec.aggregateMinutes);
  }

  return bars.slice(-1000);
}

function aggregateMtfYahooCandles(sourceBars, targetMinutes) {
  const bucketMs = targetMinutes * 60 * 1000;
  const buckets = new Map();

  for (const bar of sourceBars) {
    const timeMs = Date.parse(bar.openTime);
    const bucketTime = Math.floor(timeMs / bucketMs) * bucketMs;
    let bucket = buckets.get(bucketTime);

    if (!bucket) {
      bucket = {
        openTime: new Date(bucketTime).toISOString(),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: Number(bar.volume) || 0,
        isOpen: bucketTime + bucketMs > Date.now() + 5000
      };
      buckets.set(bucketTime, bucket);
    } else {
      bucket.high = Math.max(bucket.high, bar.high);
      bucket.low = Math.min(bucket.low, bar.low);
      bucket.close = bar.close;
      bucket.volume += Number(bar.volume) || 0;
      bucket.isOpen = bucketTime + bucketMs > Date.now() + 5000;
    }
  }

  return Array.from(buckets.values()).sort((a, b) => Date.parse(a.openTime) - Date.parse(b.openTime));
}

// ============================================================
// MAIN CALCULATION (ORIGINAL ECI LOGIC; BTC TIMEFRAME SELECTOR ENABLED)
// ============================================================

async function calculateMarket(market, env, requestedSignalInterval = "15m", customAsset = null) {
  const signalInterval = customAsset ? "15m" : resolveSignalInterval(market, requestedSignalInterval);
  const symbol = customAsset ? null : MARKETS[market].symbol;
  const candles = customAsset
    ? await fetchCustomCandles(customAsset, signalInterval, 1000, true)
    : market === "BTC"
      ? await fetchBingxBtcCandles(signalInterval, 1000)
      : market === "GOLD"
        ? await fetchBingxGoldCandles(signalInterval, 1000)
        : await fetchOHLC(symbol, signalInterval);
  const closed = candles.filter(c => c.closed);

  if (closed.length < 50) {
    throw new Error(`Not enough closed ${signalInterval} candles: ${closed.length}`);
  }

  const closes = closed.map(c => c.close);
  const eci = calculateECI(closed, 10, 1, 9);
  if (!eci.length) throw new Error("Unable to calculate ECI");

  const latest = eci[eci.length - 1];
  if (latest.stopLong === null || latest.stopShort === null) {
    throw new Error("Latest ECI values unavailable");
  }
  const previous = eci.length >= 2 ? eci[eci.length - 2] : null;

  let rawSignal = "Neutral";
  if (previous) {
    if (previous.close <= previous.stopShort && latest.close > latest.stopShort) {
      rawSignal = "Buy Long";
    } else if (previous.close >= previous.stopLong && latest.close < latest.stopLong) {
      rawSignal = "Sell Short";
    } else if (latest.close > latest.stopShort) {
      rawSignal = "Buy Long";
    } else if (latest.close < latest.stopLong) {
      rawSignal = "Sell Short";
    }
  }

  const livePrice = customAsset
    ? await fetchCustomPrice(customAsset)
    : market === "BTC"
      ? await fetchBingxBtcPrice()
      : market === "GOLD"
        ? await fetchBingxGoldPrice()
        : await fetchLivePrice(symbol);
  const rsi = calculateRSI(closes, 14);
  let rsiAlert = "RSI condition: Normal";
  if (rsi !== null) {
    if (rsi >= 75) rsiAlert = "RSI condition: Possible Exhaustion High";
    else if (rsi >= 70) rsiAlert = "RSI condition: High — Watch Momentum Loss";
    else if (rsi <= 25) rsiAlert = "RSI condition: Possible Exhaustion Low";
    else if (rsi <= 30) rsiAlert = "RSI condition: Low — Watch Momentum Loss";
  }

  const ma200 = closes.length >= 200 ? calculateMA(closes, 200) : null;
  let overallStatus = "Waiting";
  if (ma200 !== null) overallStatus = latest.close >= ma200 ? "Bullish (Above MA200)" : "Bearish (Below MA200)";

  const previousHigh = previous ? previous.high : null;
  const previousLow = previous ? previous.low : null;

  const fiveMinuteCandles = customAsset
    ? await fetchCustomCandles(customAsset, "5m", 1000, true)
    : market === "BTC"
      ? await fetchBingxBtcCandles("5m", 1000)
      : market === "GOLD"
        ? await fetchBingxGoldCandles("5m", 1000)
        : await fetchOHLC5m(symbol);
  const fiveMinuteClosed = fiveMinuteCandles.filter(c => c.closed);

  // Keep all existing keys unchanged for non-BTC markets and BTC 15m.
  // Store other BTC intervals separately so selecting 1h cannot reuse a 15m entry.
  const intervalSuffix = market === "BTC" && signalInterval !== "15m" ? `:${signalInterval}` : "";
  const stateKey = `signal:${market.replace(/[^A-Z0-9:_-]/g, "_")}${intervalSuffix}`;
  let savedState = null;
  try {
    savedState = await env.SIGNAL_STATE.get(stateKey, { type: "json" });
  } catch (error) {
    throw new Error(`Unable to read SIGNAL_STATE: ${error?.message || error}`);
  }
  let state = savedState;
  const latestCandleTime = latest.time;

  const historyKey = `history:${market.replace(/[^A-Z0-9:_-]/g, "_")}${intervalSuffix}`;
  let history = await getSignalHistory(env, historyKey);
  if (!history) {
    history = buildHistoricalHistory(eci);
    await saveSignalHistory(env, historyKey, history);
  }

  if (!state) {
    state = createSignalState(rawSignal, latest, latestCandleTime, fiveMinuteClosed);
    await saveSignalState(env, stateKey, state);
  } else if (Number(state.candleTime) === Number(latestCandleTime)) {
    // Keep existing persistent state exactly as it is on the same candle.
  } else {
    if ((state.signal === "Buy Long" || state.signal === "Sell Short") && !state.outcome) {
      const evaluation = evaluateSignalOutcome(state, closed);
      if (evaluation) {
        state.outcome = evaluation.outcome;
        state.outcomeTime = evaluation.outcomeTime;
        state.outcomePrice = evaluation.outcomePrice;
        state.resultR = evaluation.resultR;

        if (evaluation.outcome === "WIN" || evaluation.outcome === "LOSS") {
          history.push({
            signal: state.signal,
            entry: state.entry,
            stop: state.stop,
            tp1: state.tp1,
            tp2: state.tp2,
            signalTime: state.signalTime,
            outcome: evaluation.outcome,
            outcomeTime: evaluation.outcomeTime,
            outcomePrice: evaluation.outcomePrice,
            resultR: evaluation.resultR,
            source: "live"
          });
          history = trimHistory(history);
          await saveSignalHistory(env, historyKey, history);
        }
        await saveSignalState(env, stateKey, state);
      }
    }

    if (rawSignal === state.signal && (rawSignal === "Buy Long" || rawSignal === "Sell Short")) {
      state.candleTime = latestCandleTime;
      await saveSignalState(env, stateKey, state);
    } else if ((rawSignal === "Buy Long" || rawSignal === "Sell Short") && rawSignal !== state.signal) {
      state = createSignalState(rawSignal, latest, latestCandleTime, fiveMinuteClosed);
      await saveSignalState(env, stateKey, state);
    } else {
      state.candleTime = latestCandleTime;
      await saveSignalState(env, stateKey, state);
    }
  }

  // Upgrade an older active signal to 5m-structure targets without changing Entry, Stop, or Leverage.
  if (state && (state.signal === "Buy Long" || state.signal === "Sell Short") && state.entry !== null && state.stop !== null && state.tpMethod !== "5m_structure") {
    const fiveMinuteTargets = calculate5mTargets(state.signal, state.entry, state.stop, fiveMinuteClosed);
    state.tp1 = fiveMinuteTargets.tp1;
    state.tp2 = fiveMinuteTargets.tp2;
    state.tpMethod = "5m_structure";
    await saveSignalState(env, stateKey, state);
  }

  const signal = state.signal;
  const entry = state.entry;
  const stop = state.stop;
  const leverage = state.leverage;
  const tp1 = state.tp1;
  const tp2 = state.tp2;

  let entryDistance = null;
  if (livePrice !== null && entry !== null && entry !== 0) entryDistance = ((livePrice - entry) / entry) * 100;

  let tp1Reached = false;
  let tp2Reached = false;
  if (livePrice !== null && signal === "Buy Long") {
    if (tp1 !== null && livePrice >= tp1) tp1Reached = true;
    if (tp2 !== null && livePrice >= tp2) tp2Reached = true;
  } else if (livePrice !== null && signal === "Sell Short") {
    if (tp1 !== null && livePrice <= tp1) tp1Reached = true;
    if (tp2 !== null && livePrice <= tp2) tp2Reached = true;
  }

  let stopReached = false;
  if (livePrice !== null && stop !== null && !tp1Reached && !tp2Reached) {
    if (signal === "Buy Long" && livePrice <= stop) stopReached = true;
    else if (signal === "Sell Short" && livePrice >= stop) stopReached = true;
  }

  const accuracy = calculateAccuracy(history);
  return {
    market,
    signalInterval,
    signalTimeframe: signalInterval,
    ...(customAsset ? { priceSource: customAssetSourceLabel(customAsset), dataSource: customAssetSourceLabel(customAsset) } : {}),
    signal,
    leverage,
    entry,
    stop,
    price: livePrice,
    tp1,
    tp2,
    tp1Reached,
    tp2Reached,
    stopReached,
    stoppedOut: stopReached,
    tp1Status: tp1Reached ? "TP1_REACHED" : "TP1_PENDING",
    tp2Status: tp2Reached ? "TP2_REACHED" : "TP2_PENDING",
    stopStatus: stopReached ? "❌ STOPPED OUT" : "STOP_PENDING",
    tpMethod: state.tpMethod || "5m_structure",
    stopLong: latest.stopLong,
    stopShort: latest.stopShort,
    previousHigh,
    previousLow,
    rsi,
    rsiAlert,
    ma200,
    overallStatus,
    entryDistance,
    signalTime: state.signalTime,
    live: livePrice !== null,
    signalAccuracy: accuracy.accuracy,
    wins: accuracy.wins,
    losses: accuracy.losses,
    evaluated: accuracy.evaluated,
    totalSignals: history.length,
    accuracyStatus: "LIVE",
    accuracyDataCollecting: true,
    lastCompletedSignal: history.length ? history[history.length - 1] : null
  };
}

// ============================================================
// CREATE NEW PERSISTENT SIGNAL
// ============================================================

function createSignalState(signal, latest, candleTime, fiveMinuteCandles = []) {
  let entry = null, stop = null, leverage = null, tp1 = null, tp2 = null;
  if (signal === "Buy Long") {
    entry = latest.close;
    stop = latest.stopShort;
  } else if (signal === "Sell Short") {
    entry = latest.close;
    stop = latest.stopLong;
  }

  if (stop !== null && entry !== null && entry > 0) {
    const stopDistance = Math.abs(entry - stop) / entry * 100;
    if (stopDistance >= 1.50) leverage = 3;
    else if (stopDistance >= 0.90) leverage = 5;
    else if (stopDistance >= 0.50) leverage = 7;
    else leverage = 9;

    const fiveMinuteTargets = calculate5mTargets(signal, entry, stop, fiveMinuteCandles);
    tp1 = fiveMinuteTargets.tp1;
    tp2 = fiveMinuteTargets.tp2;
  }

  return {
    signal, entry, stop, leverage, tp1, tp2,
    tpMethod: "5m_structure",
    candleTime,
    signalTime: new Date(candleTime).toISOString(),
    outcome: null,
    outcomeTime: null,
    outcomePrice: null,
    resultR: null
  };
}

// ============================================================
// 5-MINUTE STRUCTURE TARGET CALCULATION
// ============================================================

function calculate5mTargets(signal, entry, stop, fiveMinuteCandles) {
  const risk = Math.abs(entry - stop);
  let fallbackTP1 = null, fallbackTP2 = null;
  if (signal === "Buy Long") {
    fallbackTP1 = entry + risk * 2;
    fallbackTP2 = entry + risk * 3;
  } else if (signal === "Sell Short") {
    fallbackTP1 = entry - risk * 2;
    fallbackTP2 = entry - risk * 3;
  }

  if (!Array.isArray(fiveMinuteCandles) || fiveMinuteCandles.length < 7 || entry === null || stop === null || !Number.isFinite(entry) || !Number.isFinite(stop)) {
    return { tp1: fallbackTP1, tp2: fallbackTP2 };
  }

  const swings = find5mSwings(fiveMinuteCandles);
  if (signal === "Buy Long") {
    const levels = uniquePriceLevels(swings.highs.filter(level => level > entry).sort((a, b) => a - b));
    return { tp1: levels.length >= 1 ? levels[0] : fallbackTP1, tp2: levels.length >= 2 ? levels[1] : fallbackTP2 };
  }
  if (signal === "Sell Short") {
    const levels = uniquePriceLevels(swings.lows.filter(level => level < entry).sort((a, b) => b - a));
    return { tp1: levels.length >= 1 ? levels[0] : fallbackTP1, tp2: levels.length >= 2 ? levels[1] : fallbackTP2 };
  }
  return { tp1: fallbackTP1, tp2: fallbackTP2 };
}

function find5mSwings(candles) {
  const highs = [], lows = [], strength = 2;
  for (let i = strength; i < candles.length - strength; i++) {
    const current = candles[i];
    let isSwingHigh = true, isSwingLow = true;
    for (let j = 1; j <= strength; j++) {
      if (current.high <= candles[i - j].high || current.high <= candles[i + j].high) isSwingHigh = false;
      if (current.low >= candles[i - j].low || current.low >= candles[i + j].low) isSwingLow = false;
    }
    if (isSwingHigh) highs.push(current.high);
    if (isSwingLow) lows.push(current.low);
  }
  return { highs, lows };
}

function uniquePriceLevels(levels) {
  const result = [];
  for (const level of levels) {
    if (!Number.isFinite(level)) continue;
    const duplicate = result.some(existing => Math.abs(existing - level) / Math.max(Math.abs(existing), 1) < 0.0002);
    if (!duplicate) result.push(level);
  }
  return result;
}

// ============================================================
// EVALUATE ACTIVE SIGNAL
// ============================================================

function evaluateSignalOutcome(state, closedCandles) {
  if (!state || !state.signal || state.entry === null || state.stop === null || state.tp1 === null) return null;
  const signalTime = Number(state.candleTime);
  const futureCandles = closedCandles.filter(candle => Number(candle.time) > signalTime);
  for (const candle of futureCandles) {
    let hitTP = false, hitSL = false;
    if (state.signal === "Buy Long") {
      hitTP = candle.high >= state.tp1;
      hitSL = candle.low <= state.stop;
    } else if (state.signal === "Sell Short") {
      hitTP = candle.low <= state.tp1;
      hitSL = candle.high >= state.stop;
    }
    if (hitTP && hitSL) return { outcome: "AMBIGUOUS", outcomeTime: candle.time, outcomePrice: null, resultR: null };
    if (hitTP) return { outcome: "WIN", outcomeTime: candle.time, outcomePrice: state.tp1, resultR: 2 };
    if (hitSL) return { outcome: "LOSS", outcomeTime: candle.time, outcomePrice: state.stop, resultR: -1 };
  }
  return null;
}

// ============================================================
// SIGNAL HISTORY / STATE
// ============================================================

async function getSignalHistory(env, key) {
  try {
    const history = await env.SIGNAL_STATE.get(key, { type: "json" });
    return Array.isArray(history) ? history : null;
  } catch (error) {
    throw new Error(`Unable to read signal history: ${error?.message || error}`);
  }
}

async function saveSignalHistory(env, key, history) {
  try {
    await env.SIGNAL_STATE.put(key, JSON.stringify(trimHistory(history)));
  } catch (error) {
    throw new Error(`Unable to save signal history: ${error?.message || error}`);
  }
}

function trimHistory(history) {
  if (!Array.isArray(history)) return [];
  if (history.length <= HISTORY_LIMIT) return history;
  return history.slice(history.length - HISTORY_LIMIT);
}

function calculateAccuracy(history) {
  if (!Array.isArray(history)) return { accuracy: null, wins: 0, losses: 0, evaluated: 0 };
  const wins = history.filter(item => item.outcome === "WIN").length;
  const losses = history.filter(item => item.outcome === "LOSS").length;
  const evaluated = wins + losses;
  const accuracy = evaluated > 0 ? Number((wins / evaluated * 100).toFixed(1)) : null;
  return { accuracy, wins, losses, evaluated };
}

function buildHistoricalHistory(eci) {
  const history = [];
  if (!Array.isArray(eci) || eci.length < 3) return history;
  let activeSignal = null;
  let activeDirection = null;
  const lastIndex = eci.length - 2;

  for (let i = 1; i <= lastIndex; i++) {
    const previous = eci[i - 1];
    const current = eci[i];
    const rawSignal = getRawSignalFromECI(previous, current);

    if (activeSignal && !activeSignal.outcome) {
      const evaluation = evaluateHistoricalCandle(activeSignal, current);
      if (evaluation) {
        activeSignal.outcome = evaluation.outcome;
        activeSignal.outcomeTime = evaluation.outcomeTime;
        activeSignal.outcomePrice = evaluation.outcomePrice;
        activeSignal.resultR = evaluation.resultR;
        if (evaluation.outcome === "WIN" || evaluation.outcome === "LOSS") history.push({ ...activeSignal, source: "historical" });
      }
    }

    if ((rawSignal === "Buy Long" || rawSignal === "Sell Short") && rawSignal !== activeDirection) {
      activeDirection = rawSignal;
      activeSignal = createSignalState(rawSignal, current, current.time, []);
    }
  }
  return trimHistory(history);
}

function evaluateHistoricalCandle(state, candle) {
  if (state.signal === "Buy Long") {
    const hitTP = candle.high >= state.tp1;
    const hitSL = candle.low <= state.stop;
    if (hitTP && hitSL) return { outcome: "AMBIGUOUS", outcomeTime: candle.time, outcomePrice: null, resultR: null };
    if (hitTP) return { outcome: "WIN", outcomeTime: candle.time, outcomePrice: state.tp1, resultR: 2 };
    if (hitSL) return { outcome: "LOSS", outcomeTime: candle.time, outcomePrice: state.stop, resultR: -1 };
  } else if (state.signal === "Sell Short") {
    const hitTP = candle.low <= state.tp1;
    const hitSL = candle.high >= state.stop;
    if (hitTP && hitSL) return { outcome: "AMBIGUOUS", outcomeTime: candle.time, outcomePrice: null, resultR: null };
    if (hitTP) return { outcome: "WIN", outcomeTime: candle.time, outcomePrice: state.tp1, resultR: 2 };
    if (hitSL) return { outcome: "LOSS", outcomeTime: candle.time, outcomePrice: state.stop, resultR: -1 };
  }
  return null;
}

function getRawSignalFromECI(previous, latest) {
  if (!previous || !latest) return "Neutral";
  if (previous.close <= previous.stopShort && latest.close > latest.stopShort) return "Buy Long";
  if (previous.close >= previous.stopLong && latest.close < latest.stopLong) return "Sell Short";
  if (latest.close > latest.stopShort) return "Buy Long";
  if (latest.close < latest.stopLong) return "Sell Short";
  return "Neutral";
}

async function saveSignalState(env, key, state) {
  try {
    await env.SIGNAL_STATE.put(key, JSON.stringify(state));
  } catch (error) {
    throw new Error(`Unable to save SIGNAL_STATE: ${error?.message || error}`);
  }
}

// ============================================================
// BIQUOTE 15m OHLC (EXISTING ECI FEED)
// ============================================================

async function fetchOHLC(symbol, interval = "15m") {
  if (!CANDLE_INTERVAL_MS[interval]) {
    throw new Error(`Unsupported ECI candle interval: ${interval}`);
  }

  // BiQuote documents native 1h candles, so create 2h candles locally from
  // aligned 1h bars instead of requesting an unsupported 2h interval.
  const sourceInterval = interval === "2h" ? "1h" : interval;
  const endpoint = `https://biquote.io/api/${symbol}/ohlc?interval=${encodeURIComponent(sourceInterval)}&limit=1000`;
  const response = await fetch(endpoint, { headers: { "Accept": "application/json" } });
  if (!response.ok) throw new Error(`BiQuote OHLC (${sourceInterval}) HTTP ${response.status}`);
  const data = await response.json();

  let rawBars = null;
  if (Array.isArray(data)) rawBars = data;
  else if (Array.isArray(data?.bars)) rawBars = data.bars;
  else if (Array.isArray(data?.data)) rawBars = data.data;
  else if (Array.isArray(data?.result)) rawBars = data.result;
  if (!rawBars) throw new Error(`BiQuote OHLC (${sourceInterval}) returned unexpected data`);

  let normalized = rawBars.map(normalizeCandle).filter(Boolean).sort((a, b) => a.time - b.time);
  if (!normalized.length) throw new Error(`BiQuote returned no usable ${sourceInterval} OHLC candles`);

  const now = Date.now();
  const sourceIntervalMs = CANDLE_INTERVAL_MS[sourceInterval] || (sourceInterval === "1d" ? 24 * 60 * 60 * 1000 : null);
  if (!sourceIntervalMs) throw new Error(`Unknown source candle interval: ${sourceInterval}`);

  // Mark source bars before aggregating so the forming 1h candle cannot be
  // mistaken for a completed 2h candle.
  normalized = normalized.map(candle => {
    const isOpen = candle.isOpen === true || candle.time + sourceIntervalMs > now + 5000;
    return { ...candle, isOpen };
  });

  if (interval === "2h") {
    normalized = aggregateTwoHourCandles(normalized, now);
  }

  const intervalMs = CANDLE_INTERVAL_MS[interval];
  return normalized.map(candle => {
    let closed = candle.isOpen !== true;
    if (candle.time + intervalMs > now + 5000) closed = false;
    return { ...candle, closed };
  });
}

function aggregateTwoHourCandles(hourlyCandles, now = Date.now()) {
  const targetMs = 2 * 60 * 60 * 1000;
  const buckets = new Map();

  for (const candle of hourlyCandles) {
    const bucketTime = Math.floor(candle.time / targetMs) * targetMs;
    let bucket = buckets.get(bucketTime);
    if (!bucket) {
      bucket = {
        time: bucketTime,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: Number(candle.volume) || 0,
        count: 0,
        sourceHasOpen: false
      };
      buckets.set(bucketTime, bucket);
    } else {
      bucket.high = Math.max(bucket.high, candle.high);
      bucket.low = Math.min(bucket.low, candle.low);
      bucket.close = candle.close;
      bucket.volume += Number(candle.volume) || 0;
    }
    bucket.count += 1;
    bucket.sourceHasOpen = bucket.sourceHasOpen || candle.isOpen === true;
  }

  const results = [];
  for (const bucket of buckets.values()) {
    const isCurrentBucket = bucket.time + targetMs > now + 5000;
    // Drop incomplete historical buckets. Keep an incomplete current bucket,
    // but mark it open so the ECI calculation ignores it until closed.
    if (bucket.count < 2 && !isCurrentBucket) continue;
    results.push({
      time: bucket.time,
      open: bucket.open,
      high: bucket.high,
      low: bucket.low,
      close: bucket.close,
      volume: bucket.volume,
      isOpen: isCurrentBucket || bucket.count < 2 || bucket.sourceHasOpen
    });
  }
  return results.sort((a, b) => a.time - b.time);
}

// ============================================================
// BIQUOTE 5m OHLC (EXISTING TP STRUCTURE FEED)
// ============================================================

async function fetchOHLC5m(symbol) {
  const endpoint = `https://biquote.io/api/${symbol}/ohlc?interval=5m&limit=1000`;
  const response = await fetch(endpoint, { headers: { "Accept": "application/json" } });
  if (!response.ok) throw new Error(`BiQuote 5m OHLC HTTP ${response.status}`);
  const data = await response.json();

  let rawBars = null;
  if (Array.isArray(data)) rawBars = data;
  else if (Array.isArray(data?.bars)) rawBars = data.bars;
  else if (Array.isArray(data?.data)) rawBars = data.data;
  else if (Array.isArray(data?.result)) rawBars = data.result;
  if (!rawBars) throw new Error("BiQuote 5m OHLC returned unexpected data");

  const normalized = rawBars.map(normalizeCandle).filter(Boolean).sort((a, b) => a.time - b.time);
  if (!normalized.length) throw new Error("BiQuote returned no usable 5m OHLC candles");

  const now = Date.now();
  const intervalMs = 5 * 60 * 1000;
  return normalized.map(candle => {
    let closed = true;
    if (candle.isOpen === true) closed = false;
    if (candle.time + intervalMs > now + 5000) closed = false;
    return { ...candle, closed };
  });
}

function normalizeCandle(item) {
  if (!item || typeof item !== "object") return null;
  const timeValue = item.openTime ?? item.open_time ?? item.timestamp ?? item.time ?? item.t;
  let time = Number(timeValue);
  if (!Number.isFinite(time)) {
    const parsed = Date.parse(timeValue);
    if (!Number.isFinite(parsed)) return null;
    time = parsed;
  }
  if (time < 10000000000) time *= 1000;

  const open = Number(item.open ?? item.o);
  const high = Number(item.high ?? item.h);
  const low = Number(item.low ?? item.l);
  const close = Number(item.close ?? item.c);
  const volume = Number(item.volume ?? item.v ?? 0);
  if (![open, high, low, close].every(Number.isFinite)) return null;

  return {
    time,
    open,
    high,
    low,
    close,
    volume,
    isOpen: item.isOpen ?? item.is_open ?? false
  };
}

// ============================================================
// LIVE PRICE (EXISTING BIQUOTE FEED)
// ============================================================

async function fetchLivePrice(symbol) {
  const endpoint = `https://biquote.io/api/${symbol}`;
  const response = await fetch(endpoint, { headers: { "Accept": "application/json" } });
  if (!response.ok) throw new Error(`BiQuote price HTTP ${response.status}`);
  const data = await response.json();

  const candidates = [
    data?.mid, data?.price, data?.lastPrice, data?.last, data?.close, data?.c,
    data?.data?.mid, data?.data?.price, data?.data?.lastPrice, data?.data?.last, data?.data?.close
  ];
  for (const value of candidates) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  const direct = Number(data);
  if (Number.isFinite(direct)) return direct;
  return null;
}

// ============================================================
// ECI CALCULATION ENGINE (EXISTING SETTINGS P=10, X=1, Q=9)
// ============================================================

function calculateECI(candles, P = 10, X = 1, Q = 9) {
  const result = [];
  if (candles.length < P + Q) return result;

  const tr = [];
  for (let i = 0; i < candles.length; i++) {
    const current = candles[i];
    if (i === 0) tr.push(current.high - current.low);
    else {
      const previousClose = candles[i - 1].close;
      const range1 = current.high - current.low;
      const range2 = Math.abs(current.high - previousClose);
      const range3 = Math.abs(current.low - previousClose);
      tr.push(Math.max(range1, range2, range3));
    }
  }

  const atr = new Array(candles.length).fill(null);
  if (tr.length >= P) {
    let initialATR = 0;
    for (let i = 0; i < P; i++) initialATR += tr[i];
    initialATR /= P;
    atr[P - 1] = initialATR;
    for (let i = P; i < tr.length; i++) atr[i] = (atr[i - 1] * (P - 1) + tr[i]) / P;
  }

  const preliminaryLong = new Array(candles.length).fill(null);
  const preliminaryShort = new Array(candles.length).fill(null);
  for (let i = P - 1; i < candles.length; i++) {
    if (atr[i] === null) continue;
    let highestHigh = -Infinity;
    let lowestLow = Infinity;
    for (let j = i - P + 1; j <= i; j++) {
      highestHigh = Math.max(highestHigh, candles[j].high);
      lowestLow = Math.min(lowestLow, candles[j].low);
    }
    preliminaryLong[i] = highestHigh - X * atr[i];
    preliminaryShort[i] = lowestLow + X * atr[i];
  }

  const stopLong = new Array(candles.length).fill(null);
  const stopShort = new Array(candles.length).fill(null);
  for (let i = 0; i < candles.length; i++) {
    if (i < P - 1 + Q - 1) continue;
    let highestPreliminaryLong = -Infinity;
    let lowestPreliminaryShort = Infinity;
    for (let j = i - Q + 1; j <= i; j++) {
      if (preliminaryLong[j] !== null) highestPreliminaryLong = Math.max(highestPreliminaryLong, preliminaryLong[j]);
      if (preliminaryShort[j] !== null) lowestPreliminaryShort = Math.min(lowestPreliminaryShort, preliminaryShort[j]);
    }
    if (Number.isFinite(highestPreliminaryLong)) stopLong[i] = highestPreliminaryLong;
    if (Number.isFinite(lowestPreliminaryShort)) stopShort[i] = lowestPreliminaryShort;
  }

  for (let i = 0; i < candles.length; i++) {
    if (stopLong[i] === null || stopShort[i] === null) continue;
    result.push({
      time: candles[i].time,
      open: candles[i].open,
      high: candles[i].high,
      low: candles[i].low,
      close: candles[i].close,
      stopLong: stopLong[i],
      stopShort: stopShort[i]
    });
  }
  return result;
}

// ============================================================
// RSI
// ============================================================

function calculateRSI(closes, period = 14) {
  if (closes.length <= period) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }
  let averageGain = gains / period;
  let averageLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;
    averageGain = (averageGain * (period - 1) + gain) / period;
    averageLoss = (averageLoss * (period - 1) + loss) / period;
  }
  if (averageLoss === 0) return 100;
  const rs = averageGain / averageLoss;
  return 100 - (100 / (1 + rs));
}

function calculateMA(values, period) {
  if (values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) sum += values[i];
  return sum / period;
}


// Verify a Supabase access token using the project's Auth endpoint.
// SUPABASE_PUBLISHABLE_KEY is the current configured key; ANON_KEY remains
// supported for older Cloudflare environments.
async function authenticateSupabaseUser(request, env) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return { ok: false, status: 401, error: "A valid Supabase access token is required." };
  }

  const supabaseUrl = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  const supabaseApiKey = env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseApiKey) {
    return {
      ok: false,
      status: 503,
      error: "Supabase Auth is not configured. Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in this Worker."
    };
  }

  try {
    const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${match[1]}`,
        apikey: supabaseApiKey,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      return { ok: false, status: 401, error: "The user session is invalid or expired." };
    }
    const user = await response.json();
    if (!user || typeof user.id !== "string" || !user.id) {
      return { ok: false, status: 401, error: "Supabase did not return a verified user identity." };
    }
    return { ok: true, user };
  } catch (_) {
    return { ok: false, status: 502, error: "Unable to verify the user session with Supabase." };
  }
}

// Compare secret strings without returning early on the first differing character.
function constantTimeEqual(a, b) {
  const left = new TextEncoder().encode(String(a));
  const right = new TextEncoder().encode(String(b));
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) diff |= (left[i % (left.length || 1)] || 0) ^ (right[i % (right.length || 1)] || 0);
  return diff === 0;
}

// Sign a BingX USDT-M futures request. Parameters are sorted before signing;
// secrets remain in Worker environment bindings and are never returned to clients.
async function bingxSignedRequest(env, method, path, inputParams) {
  const params = { ...inputParams };
  // BingX verifies the signature against the UNENCODED parameter string. Sign the raw
  // values, then URL-encode only the values in the request URL (required for JSON
  // parameters such as stopLoss/takeProfit). Plain values are identical either way.
  const sortedKeys = Object.keys(params).sort();
  const signingString = sortedKeys.map(key => `${key}=${String(params[key])}`).join("&");
  const canonical = sortedKeys.map(key => `${key}=${encodeURIComponent(String(params[key]))}`).join("&");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.BINGX_SECRET_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signatureBytes = await crypto.subtle.sign("HMAC", key, encoder.encode(signingString));
  const signature = Array.from(new Uint8Array(signatureBytes)).map(byte => byte.toString(16).padStart(2, "0")).join("");
  const endpoint = `https://open-api.bingx.com${path}?${canonical}&signature=${signature}`;
  const response = await fetch(endpoint, {
    method,
    headers: { "X-BX-APIKEY": env.BINGX_API_KEY, "Accept": "application/json", "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10000)
  });
  const raw = await response.text();
  let payload;
  try { payload = raw ? JSON.parse(raw) : {}; } catch (_) { throw new Error(`BingX returned a non-JSON response (HTTP ${response.status}).`); }
  if (!response.ok && payload?.code === undefined) throw new Error(`BingX HTTP ${response.status}: ${String(payload?.msg || raw).slice(0, 180)}`);
  return payload;
}

// ============================================================
// JSON RESPONSE
// ============================================================

let btcContractRulesCache = { at: 0, value: null };
async function getBtcContractRules() {
  const now = Date.now();
  if (btcContractRulesCache.value && now - btcContractRulesCache.at < 300000) return btcContractRulesCache.value;
  try {
    const endpoint = new URL("https://open-api.bingx.com/openApi/swap/v2/quote/contracts");
    endpoint.searchParams.set("symbol", "BTC-USDT");
    const response = await fetch(endpoint.toString(), {
      method: "GET",
      headers: { "Accept": "application/json" },
      signal: AbortSignal.timeout(8000)
    });
    const bodyText = await response.text();
    if (!response.ok) return { ok: false, error: `BingX contract rules HTTP ${response.status}. Order blocked for safety.` };
    let payload;
    try { payload = JSON.parse(bodyText); }
    catch (_) { return { ok: false, error: "BingX contract rules returned invalid JSON. Order blocked for safety." }; }
    if (String(payload?.code) !== "0") return { ok: false, error: `BingX contract rules error ${payload?.code ?? "unknown"}. Order blocked for safety.` };
    const rows = Array.isArray(payload?.data) ? payload.data : [];
    const row = rows.find(item => String(item?.symbol || "").toUpperCase() === "BTC-USDT");
    const pricePrecision = Number(row?.pricePrecision);
    const quantityPrecision = Number(row?.quantityPrecision);
    if (!row || !Number.isInteger(pricePrecision) || pricePrecision < 0 || pricePrecision > 8 ||
        !Number.isInteger(quantityPrecision) || quantityPrecision < 0 || quantityPrecision > 8) {
      return { ok: false, error: "BingX did not return valid BTC-USDT precision rules. Order blocked for safety." };
    }
    const minQuantity = Number(row.tradeMinQuantity);
    const minNotionalUsd = Number(row.tradeMinUSDT);
    const value = {
      ok: true,
      pricePrecision,
      quantityPrecision,
      minQuantity: Number.isFinite(minQuantity) && minQuantity > 0 ? minQuantity : 0,
      minNotionalUsd: Number.isFinite(minNotionalUsd) && minNotionalUsd > 0 ? minNotionalUsd : 0
    };
    btcContractRulesCache = { at: now, value };
    return value;
  } catch (error) {
    return { ok: false, error: `BingX contract rules could not be read (${String(error?.message || error).slice(0, 120)}). Order blocked for safety.` };
  }
}

function roundToDecimals(value, decimals) {
  if (!Number.isFinite(value)) return value;
  return Number(value.toFixed(decimals));
}

function floorToDecimals(value, decimals) {
  if (!Number.isFinite(value)) return value;
  const factor = Math.pow(10, decimals);
  return Number((Math.floor(value * factor + 1e-9) / factor).toFixed(decimals));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json"
    }
  });
}
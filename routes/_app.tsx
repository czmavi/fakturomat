import { define } from "../utils.ts";
import { MAX_TRACE_PATH_LENGTH } from "@/services/request_telemetry.ts";

export default define.page(function App({ Component }) {
  return (
    <html>
      <head>
        <meta charset="utf-8" />
        {
          /* Fresh applies its CSP nonce. Install the privacy filter synchronously
            before the browser SDK captures even its first exception. */
        }
        <script
          // deno-lint-ignore react-no-danger -- static bootstrap with a numeric size limit
          dangerouslySetInnerHTML={{
            __html: `window.CaretSixControlConfig = {
          serviceName: "fakturomat-browser",
          beforeSend(span) {
            if (!["browser.exception", "contact.ares.lookup"].includes(span.name)) return null;
            if (span.status?.code === 2 || span.events?.some(event => event.name === "exception")) {
              span.attributes = [{ key: "url.path", value: { stringValue: window.location.pathname.slice(0, ${MAX_TRACE_PATH_LENGTH}) } }];
            } else {
              delete span.attributes;
            }
            for (const event of span.events || []) event.attributes = [];
            return span;
          }
        };`,
          }}
        />
        <script
          src="https://controlpanel.caretsix.com/telemetry/browser-v1.js"
          crossorigin="anonymous"
        >
        </script>
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <meta name="color-scheme" content="light" />
        <meta name="theme-color" content="#183e2a" />
        <meta name="apple-mobile-web-app-title" content="Fakturomat" />
        <link rel="icon" href="/favicon.ico?v=2" sizes="16x16 32x32 48x48" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any" />
        <link
          rel="apple-touch-icon"
          href="/apple-touch-icon.png"
          sizes="180x180"
        />
        <link
          rel="mask-icon"
          href="/safari-pinned-tab.svg"
          {...{ color: "#183e2a" }}
        />
        <link rel="manifest" href="/site.webmanifest" />
        <title>Fakturomat</title>
      </head>
      <body>
        <Component />
      </body>
    </html>
  );
});

/* generated from src/protocol.ts by scripts/build.mjs: do not edit; npm run build */ // Minimal MCP-over-stdio transport: newline-delimited JSON-RPC 2.0.
// Zero dependencies; only the methods pi's client actually uses.

                             
                 
                              
                 
                   
 

                              
                 
                             
                   
                                                            
 

                                                                                         

const PROTOCOL_VERSION = "2025-06-18";

const ERR_PARSE = -32768;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;

                             
               
                  
 

export function handleRpcMessage(
  raw        ,
  handler            ,
  serverInfo            ,
)                              {
  let request            ;
  try {
    request = JSON.parse(raw)              ;
  } catch {
    return Promise.resolve({
      jsonrpc: "2.0",
      id: null,
      error: { code: ERR_PARSE, message: "parse error" },
    });
  }
  if (typeof request !== "object" || request === null || typeof request.method !== "string") {
    return Promise.resolve({
      jsonrpc: "2.0",
      id: null,
      error: { code: ERR_PARSE, message: "not a JSON-RPC request" },
    });
  }
  const isNotification = request.id === undefined || request.id === null;
  if (isNotification) {
    return Promise.resolve(null);
  }

  return Promise.resolve()
    .then(() => dispatch(request, handler, serverInfo))
    .then((result) => ({ jsonrpc: "2.0"         , id: request.id , result }))
    .catch((err         ) => {
      if (err instanceof RpcError) {
        return {
          jsonrpc: "2.0"         ,
          id: request.id ,
          error: { code: err.code, message: err.message },
        };
      }
      return {
        jsonrpc: "2.0"         ,
        id: request.id ,
        error: { code: -32603, message: `internal error: ${String(err)}` },
      };
    });
}

export class RpcError extends Error {
           code        ;
  constructor(code        , message        ) {
    super(message);
    this.code = code;
  }
}

async function dispatch(request            , handler            , serverInfo            )                   {
  switch (request.method) {
    case "initialize": {
      const params = (request.params ?? {})                                 ;
      const version =
        typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION;
      return {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo,
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return handler("tools/list", request.params ?? {});
    case "tools/call":
      return handler("tools/call", request.params ?? {});
    default:
      throw new RpcError(ERR_METHOD_NOT_FOUND, `method not found: ${request.method}`);
  }
}

export function invalidParams(message        )           {
  return new RpcError(ERR_INVALID_PARAMS, message);
}

// Reads newline-delimited requests from `input` and writes responses to
// `output`. Resolves when the input ends.
export async function serve(
  input                       ,
  output                       ,
  handler            ,
  serverInfo            ,
)                {
  let buffer = "";
  const pending                  = [];
  for await (const chunk of input                                  ) {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        const write = handleRpcMessage(line, handler, serverInfo).then((response) => {
          if (response) {
            output.write(JSON.stringify(response) + "\n");
          }
        });
        pending.push(write);
      }
      newline = buffer.indexOf("\n");
    }
  }
  await Promise.all(pending);
}

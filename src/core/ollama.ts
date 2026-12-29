/**
 * The address of an Ollama server without the `/v1` at its end. The chat API
 * needs that part, so many people have it in their settings, and everything
 * else at the server is found without it.
 */
export function ollamaServer(address?: string): string {
  const base = address || process.env.OLLAMA_BASE_URL || "http://localhost:11434";
  let end = base.length;
  while (end > 0 && base[end - 1] === "/") end--;
  return base.slice(0, base.endsWith("/v1", end) ? end - 3 : end);
}

/** Is a local Ollama actually running? Used by `oce setup` to lead with it. */
export async function probeOllama(timeoutMs = 1500): Promise<{ up: boolean; models: string[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${ollamaServer()}/api/tags`, { signal: controller.signal });
    if (!res.ok) return { up: false, models: [] };
    const body = await res.json() as { models?: { name?: string }[] };
    return { up: true, models: (body.models ?? []).map(m => m.name ?? "").filter(Boolean) };
  } catch {
    return { up: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

// Query only an explicitly selected, loopback Ollama endpoint. Some proxies
// expose only the OpenAI surface. In that case the model ID rules still apply.
export async function localVision(base:string,model:string):Promise<boolean|undefined>{
 try {
   const url=new URL(base);
   if(!["localhost","127.0.0.1","[::1]"].includes(url.hostname)||url.search||url.hash||url.username||url.password)return undefined;
   const result=await fetch(ollamaServer(base)+"/api/show",{
     method:"POST",redirect:"error",headers:{"Content-Type":"application/json"},
     body:JSON.stringify({model}),signal:AbortSignal.timeout(2000)
   });
   if(!result.ok || !result.body){await result.body?.cancel();return undefined;}
   const reader=result.body.getReader();
   const decoder=new TextDecoder();
   let data="";
   for(;;){
     const part=await reader.read();
     if(part.done)break;
     data+=decoder.decode(part.value,{stream:true});
     if(data.length>1048576){await reader.cancel();return undefined;}
   }
   const caps=JSON.parse(data+decoder.decode())?.capabilities;
   return Array.isArray(caps)?caps.includes("vision"):undefined;
 }catch{return undefined;}
}

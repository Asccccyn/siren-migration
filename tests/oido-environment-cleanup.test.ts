import { expect, it } from 'vitest';
import { createOidoEnvironmentAnalyzer } from '../packages/voice-core/src/oido-environment-adapter.ts';

for (const scenario of ['job-proof','lost-and-reconciled','retained','unconfirmed','legacy'] as const) {
  it(`environment raw-audio status requires a matching cleanup receipt: ${scenario}`,async()=>{
    const requests: Array<Record<string,unknown>>=[];
    let wholeDeletes=0,legacyCancels=0;
    const analyzer=createOidoEnvironmentAnalyzer({baseUrl:'http://127.0.0.1:1',token:'synthetic',fetchImpl:async(url,options)=>{
      const path=String(url);
      if(path.endsWith('/v1/audio:ingest')) return Response.json({audio_id:'aud_synthetic'});
      if(path.endsWith('/v1/analyses')) return Response.json({analysis_id:'run_synthetic',state:'ready',environment:{events:[]}});
      if(options?.method==='DELETE') {
        wholeDeletes++;
        return new Response('{}',{status:503});
      }
      if(path.endsWith('/v1/analyses:cancel-by-key')) {
        requests.push(JSON.parse(String(options?.body)));
        if(scenario==='lost-and-reconciled' && requests.length===1) throw new Error('synthetic lost response');
        if(scenario==='job-proof'||scenario==='lost-and-reconciled') return Response.json({temporary_audio_state:'purged'});
        if(scenario==='retained') return Response.json({temporary_audio_state:'retained'});
        return new Response('{}',{status:scenario==='legacy'?404:503});
      }
      if(path.endsWith('/v1/analyses/run_synthetic/cancel')) { legacyCancels++; return Response.json({cancelled:false}); }
      throw new Error('unexpected fixture request');
    }});
    const observation=await analyzer({pcm:Buffer.alloc(32000),meta:{callId:'synthetic',captureId:'capture',conversationId:'primary',windowIndex:1,
      from:'2026-12-02T00:00:00Z',to:'2026-12-02T00:00:01Z'}},new AbortController().signal);
    expect(observation.rawAudioPurged).toBe(scenario==='job-proof'||scenario==='lost-and-reconciled');
    expect(wholeDeletes).toBe(0);
    expect(legacyCancels).toBe(scenario==='legacy'?1:0);
    expect(requests[0]).toMatchObject({audio_ref:'siren:env_synthetic_capture_1',idempotency_key:'env:synthetic:capture:1',scope_key:'call:synthetic:cap:capture'});
    if(scenario==='unconfirmed'||scenario==='lost-and-reconciled') expect(requests).toEqual([requests[0],requests[0]]);
  });
}

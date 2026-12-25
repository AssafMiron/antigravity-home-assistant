# AI Tasks, Assist Satellites & MCP (Home Assistant 2026)

## Key Updates
| Outdated | Modern | Since |
| --- | --- | --- |
| Parsing free-text `conversation.process` output | `ai_task.generate_data` with `structure:` | 2025.8 |
| TTS-only alerts | `assist_satellite.announce` / `start_conversation` / `ask_question` | 2025.2 / 2025.7 |
| Tool names `GetLiveContext`, `HassTurnOn` in custom prompts | `homeassistant__GetLiveContext`, `intent__HassTurnOn` | 2026.9 |
| Manual MCP Server setup | **Settings → System → AI → Model Context Protocol** | 2026.10 |

## Structured Vision / Data Extraction (`ai_task.generate_data`)
```yaml
- action: ai_task.generate_data
  data:
    task_name: "Front door check"
    instructions: "Say whether a person is visible and summarize in one sentence."
    structure:
      person_present:
        description: "True if a person is visible"
        required: true
        selector:
          boolean:
      summary:
        description: "One-sentence description"
        selector:
          text:
    attachments:
      - media_content_id: media-source://camera/camera.front_door
        media_content_type: image/jpeg
  response_variable: result
- if:
    - condition: template
      value_template: "{{ result.data.person_present | default(false) }}"
  then:
    - action: notify.notify
      data:
        title: "Visitor at front door"
        message: "{{ result.data.summary }}"
```
- Trigger AI tasks on real events (motion, doorbell), never short `time_pattern` loops.
- Always guard `result.data` before acting on it in case the model returns empty output.
- Leave `entity_id` out if a default AI Task entity is set in **Settings → System → General** (helps share blueprints).

## Image Generation (`ai_task.generate_image`, 2025.10+)
Returns `<response_variable>.url` (supported only by integrations with image generation enabled).

## Voice Satellites (`assist_satellite.*`)
- `assist_satellite.announce`: one-way announcement with optional `preannounce: true`.
- `assist_satellite.start_conversation`: speaks `start_message`, then listens using the satellite's conversation agent (`extra_system_prompt` supported).
- `assist_satellite.ask_question` (2025.7+): matches the reply locally against sentence templates.

# Локальный сервер Qwen на Windows

Понадобятся сборка llama.cpp с CUDA не ниже b13005 и все части GGUF-модели. Скрипты по умолчанию смотрят в каталог сборки b13171. Для ThinkingCap-Qwen4 используйте вариант Q4_K_M и укажите первый файл, если модель разбита на части. Для другой совместимой модели укажите её GGUF. Таблица потребления видеопамяти рассчитана для ThinkingCap-Qwen4 Q4_K_M. На другой модели можно начать с `-CpuOnly -DisableMtp`. [Сборки llama.cpp](https://github.com/ggml-org/llama.cpp/releases), [модель bottlecapai/ThinkingCap-Qwen4-35B-A3B-GGUF](https://huggingface.co/bottlecapai/ThinkingCap-Qwen4-35B-A3B-GGUF)

Скопируйте четыре скрипта в одну папку. По умолчанию рабочая папка сервера — `E:\local-llm`, порт — `8091`. Поместите туда сборку и модель по путям ниже или передайте свои абсолютные пути в `start-server.ps1`, `ensure-server.ps1` и `restart-server.ps1`.

| Параметр | Значение по умолчанию |
|---|---|
| `-Root` | `E:\local-llm`. Общая папка состояния и журналов одной установки. |
| `-Port` | `8091`. Сервер слушает только `127.0.0.1`. |
| `-LlamaServer` | `<Root>\llama.cpp\b13171\llama-server.exe`. |
| `-ModelPath` | `<Root>\models\ThinkingCap-Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf`. |
| `-CpuOnly`, `-DisableMtp` | По умолчанию выключены. Включите первый для работы на CPU, второй для запуска без MTP. |

```powershell
& '.\ensure-server.ps1' -Root 'D:\Model service' -Port 8092 `
    -LlamaServer 'D:\Programs\llama.cpp\llama-server.exe' `
    -ModelPath 'D:\Models\model.gguf' -DisableMtp
```

`ensure-server.ps1` проверяет `/health`, при необходимости запускает отдельную обёртку и ждёт готовности. Если сервер уже запущен без обёртки, `start-server.ps1 -WatchOnly` берёт на себя контроль простоя. Для ручного перезапуска вызовите `restart-server.ps1` с теми же параметрами. `stop-llama-graceful.ps1` обёртки вызывают сами для мягкой остановки.

Обёртка выбирает GPU, PARTIAL или CPU по свободной памяти из `nvidia-smi` и расчётной вместимости. Во всех режимах один слот. Окно GPU и PARTIAL — 65 536 токенов, CPU — 131 072. Если видеопамять освободилась после запуска на CPU, перед очередным поручением `ensure-server.ps1` запрашивает перезапуск. Обёртка перезапускает только свободный сервер, а мост ждёт его готовности. Для кэша ключей и значений используется `q8_0`, для повторного использования общего начала запроса — `--cache-reuse 256`. Обёртка пишет фактический размер окна в `server-info.json` и останавливает сервер через 30 минут простоя. Чтобы изменить порог, запишите целое число минут в `idle-minutes.txt` и перезапустите обёртку.

`server.log` содержит события обёртки, `server-stdout.log` и `server-stderr.log` — вывод текущего запуска. PID, журналы и файлы состояния создаются в `-Root` во время работы.

## Подключение моста

Мост перед каждой задачей вызывает `ensure_command` списком аргументов. Обёртка печатает одну строку с состоянием, режимом и временем ожидания. После готовности мост читает окно слота и отправляет запрос в llama-server. HTTP-алиас модели в этих скриптах — `thinkingcap-qwen4`.

| Поле `adapter_params` | Назначение |
|---|---|
| `base_url` | `http://127.0.0.1:8091/v1`. Порт должен совпадать с `-Port`. |
| `model` | `thinkingcap-qwen4`, алиас llama-server. |
| `timeout_ms` | Сколько мост ждёт генерацию. По умолчанию 900 000 мс. |
| `ensure_command` | Исполняемый файл и аргументы для запуска `ensure-server.ps1`. `null` подходит для сервера, который запускается и управляется отдельно. |
| `activity_file` | Абсолютный путь к `last-used.txt` в той же папке `-Root`. |
| `server_info_file` | Абсолютный путь к `server-info.json` в той же папке `-Root`. |
| `reserve_tokens` | Запас окна под ответ. По умолчанию 4096 токенов. |

Пример `adapter_params` для стандартной установки.

```json
{
  "base_url": "http://127.0.0.1:8091/v1",
  "model": "thinkingcap-qwen4",
  "timeout_ms": 900000,
  "ensure_command": ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "E:\\local-llm\\ensure-server.ps1", "-TimeoutSec", "300"],
  "activity_file": "E:\\local-llm\\last-used.txt",
  "server_info_file": "E:\\local-llm\\server-info.json",
  "reserve_tokens": 4096
}
```

Для первой регистрации установите код моста с адаптером `local-http`. Затем вызовите `team_members` с `action: "add"`, текущим `expected_rev`, причиной в `reason` и дословной цитатой владельца в `quote`. В `member` передайте `id: "qwen"`, `title: "Qwen"`, `family: "qwen"`, `external: true`, `specialization: "Чтение и сводка"`, `adapter: "local-http"`, свои `adapter_params`, `state: "active"`, `pause: null` и роли `{"receives":true,"sends":false,"voter":false,"writer":false,"literary":false,"conductor":false,"fallback_conductor":false}`. Повторно запустите установку, чтобы сервер `qwen` появился в конфигурациях клиентов.

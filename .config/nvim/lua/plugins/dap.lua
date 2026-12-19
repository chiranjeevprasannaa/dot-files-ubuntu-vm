return {
  {
    "mfussenegger/nvim-dap",
    -- Last revision before the minimum supported version moved to Neovim 0.11.7.
    commit = "bd3e14aa277aed6a5e73b65f4dd2ad193a4a79d1",
    lazy = true,
    init = function()
      require("config.dap_breakpoints").init()
    end,
    dependencies = {
      { "rcarriga/nvim-dap-ui", dependencies = { "nvim-neotest/nvim-nio" } },
      "theHamsta/nvim-dap-virtual-text",
    },
    -- stylua: ignore
    keys = {
      { "<leader>db", function() require("dap").toggle_breakpoint() end, desc = "Toggle Breakpoint" },
      { "<leader>dl", function() require("config.dap_breakpoints").list() end, desc = "List / Jump to Breakpoint" },
      { "<leader>dx", function() require("dap").clear_breakpoints() end, desc = "Clear All Breakpoints" },
      { "<leader>dB", function() require("dap").set_breakpoint(vim.fn.input("Breakpoint condition: ")) end, desc = "Conditional Breakpoint" },
      { "<leader>dc", function() require("dap").continue() end, desc = "Start / Continue" },
      { "<leader>dO", function() require("dap").step_over() end, desc = "Step Over" },
      { "<leader>di", function() require("dap").step_into() end, desc = "Step Into" },
      { "<leader>do", function() require("dap").step_out() end, desc = "Step Out" },
      { "<leader>dP", function() require("dap").pause() end, desc = "Pause" },
      { "<leader>du", function() require("dapui").toggle() end, desc = "Toggle Debug UI" },
      { "<leader>de", function() require("dapui").eval() end, mode = { "n", "x" }, desc = "Evaluate Expression" },
      { "<leader>ds", function() require("dapui").float_element("stacks", { enter = true }) end, desc = "Call Stack" },
      { "<leader>dv", function() require("dapui").float_element("scopes", { enter = true }) end, desc = "Variable Scopes" },
      { "<leader>dt", function()
        local dap = require("dap")
        local session = dap.session()
        if session and session.config.request == "attach" then
          dap.disconnect({ terminateDebuggee = false })
        else
          dap.terminate()
        end
      end, desc = "Detach / Stop Launched Program" },
    },
    config = function()
      local dap = require("dap")
      require("config.dap_breakpoints").setup(dap)
      local ui = require("dapui")
      -- GDB implements DAP terminate as "kill". Protect attached processes
      -- even when Stop, restart or a command bypasses the detach keymap.
      dap.listeners.on_session["gdb_detach_only"] = function(_, session)
        if not session or session.config.request ~= "attach" then
          return
        end
        local adapter = session.config.type
        if (adapter ~= "rgw_attach" and adapter ~= "gdb") or session.detach_only then
          return
        end
        session.detach_only = true
        local request = session.request
        session.request = function(self, command, args, callback)
          if command == "terminate" or command == "disconnect" then
            return request(self, "disconnect", { terminateDebuggee = false }, callback)
          end
          return request(self, command, args, callback)
        end
      end
      ui.setup()
      local virtual_text = require("nvim-dap-virtual-text")
      virtual_text.setup({ virt_text_pos = "eol" })

      -- These switches affect the whole editor. Restore their previous state
      -- after the last low-memory session, including failed attaches.
      local low_sessions = {}
      local restore_clangd, restore_text
      dap.listeners.on_session["rgw_low_memory"] = function(_, session)
        if
          not session
          or session.config.type ~= "rgw_attach"
          or not session.config.lowMemory
          or low_sessions[session]
        then
          return
        end
        local first = not next(low_sessions)
        low_sessions[session] = true
        session.on_close["rgw_low_memory"] = vim.schedule_wrap(function()
          low_sessions[session] = nil
          if next(low_sessions) or vim.v.exiting ~= vim.NIL then
            return
          end
          if restore_text then
            virtual_text.enable()
          end
          if restore_clangd then
            vim.lsp.enable("clangd")
          end
        end)
        if first then
          restore_clangd = vim.lsp.is_enabled("clangd")
          restore_text = virtual_text.is_enabled()
          if restore_clangd then
            vim.lsp.enable("clangd", false)
            -- clangd can finish LSP shutdown while its Ceph indexer keeps running.
            for _, client in ipairs(vim.lsp.get_clients({ name = "clangd", _uninitialized = true })) do
              client:stop(true)
              vim.defer_fn(function()
                client:stop(true)
              end, 1500)
            end
          end
          if restore_text then
            virtual_text.disable()
          end
        end
      end

      vim.api.nvim_set_hl(0, "DapStoppedLine", { default = true, link = "Visual" })
      for name, icon in pairs(LazyVim.config.icons.dap) do
        local sign = type(icon) == "table" and icon or { icon }
        vim.fn.sign_define("Dap" .. name, {
          text = sign[1],
          texthl = sign[2] or "DiagnosticInfo",
          linehl = sign[3],
          numhl = sign[3],
        })
      end

      dap.listeners.after.event_initialized["debug_ui"] = function(session)
        session.on_close["debug_ui"] = vim.schedule_wrap(function()
          if not dap.session() then
            -- Disconnect can close GDB without a terminated event.
            require("nvim-dap-virtual-text").refresh()
            for _, win in ipairs(vim.api.nvim_list_wins()) do
              if vim.api.nvim_win_is_valid(win) and vim.api.nvim_win_get_config(win).relative ~= "" then
                local ft = vim.bo[vim.api.nvim_win_get_buf(win)].filetype
                if ft:match("^dapui_") then
                  vim.api.nvim_win_close(win, true)
                end
              end
            end
            ui.close()
          end
        end)
        ui.open()
      end

      local build = vim.fn.expand("~/ceph/build")
      local rgw = build .. "/bin/radosgw"
      dap.adapters.gdb = {
        type = "executable",
        command = "gdb",
        args = { "--quiet", "--interpreter=dap", "-iex", "set debuginfod enabled off" },
        options = { initialize_timeout_sec = 120 },
      }
      -- Only elevate an explicit attach to this build, never a launch.
      dap.adapters.rgw_attach = function(callback, config)
        local exe = vim.uv.fs_realpath(rgw)
        if
          config.request ~= "attach"
          or config.program ~= rgw
          or type(config.pid) ~= "number"
          or not exe
          or vim.uv.fs_readlink("/proc/" .. config.pid .. "/exe") ~= exe
        then
          vim.notify("RGW target changed. Select the running radosgw again.", vim.log.levels.ERROR)
          return
        end
        vim.notify("Attaching to RGW PID " .. config.pid .. ". Loading symbols can take a minute.")
        local adapter = {
          type = "executable",
          command = "/usr/bin/sudo",
          args = {
            "-n",
            "-H",
            "/usr/bin/gdb",
            "-nx",
            "--quiet",
            "--interpreter=dap",
            "-iex",
            "set auto-load off",
            "-iex",
            "set debuginfod enabled off",
          },
          options = { initialize_timeout_sec = 120, disconnect_timeout_sec = 15 },
        }
        if config.lowMemory then
          vim.list_extend(adapter.args, {
            "-iex",
            "set auto-solib-add off",
            "-iex",
            "maint set worker-threads 1",
            "-iex",
            "set print elements 32",
            "-iex",
            "set print max-depth 3",
          })
        end
        callback(adapter)
      end
      dap.listeners.after.event_stopped["rgw_attach"] = function(session, event)
        if session.config.type == "rgw_attach" and event.reason == "attach" then
          vim.notify("RGW attached and paused. Press <leader>dc to accept requests.")
        end
      end
      local configs = {
        {
          name = "RGW: attach to radosgw (sudo GDB)",
          type = "rgw_attach",
          request = "attach",
          program = rgw,
          pid = function()
            local exe = vim.uv.fs_realpath(rgw)
            local matches = require("dap.utils").get_processes({
              filter = function(proc)
                return exe and vim.uv.fs_readlink("/proc/" .. proc.pid .. "/exe") == exe
              end,
            })
            if #matches == 0 then
              vim.notify("No accessible process running " .. rgw, vim.log.levels.WARN)
              return dap.ABORT
            end
            local proc = require("dap.ui").pick_one(matches, "Attach to RGW", function(item)
              return item.pid .. "  " .. item.name
            end)
            return proc and proc.pid or dap.ABORT
          end,
        },
        {
          name = "RGW: launch vstart Beast (8000)",
          type = "gdb",
          request = "launch",
          program = rgw,
          cwd = build,
          args = { "-f", "-c", build .. "/ceph.conf", "-n", "client.rgw.8000" },
        },
        {
          name = "GDB: launch executable",
          type = "gdb",
          request = "launch",
          cwd = "${workspaceFolder}",
          program = function()
            local path = vim.fn.input("Executable: ", vim.fn.getcwd() .. "/", "file")
            return path ~= "" and path or dap.ABORT
          end,
        },
        {
          name = "GDB: attach to process",
          type = "gdb",
          request = "attach",
          pid = require("dap.utils").pick_process,
        },
      }
      table.insert(
        configs,
        1,
        vim.tbl_extend("force", configs[1], {
          name = "RGW: Low Memory Attach (sudo GDB)",
          lowMemory = true,
        })
      )
      for _, ft in ipairs({ "c", "cpp" }) do
        dap.configurations[ft] = vim.list_extend(dap.configurations[ft] or {}, configs)
      end
    end,
  },
}

local controls = require("config.rgw_controls")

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
      { "<leader>dc", function()
        local dap = require("dap")
        if vim.bo.filetype == "snacks_dashboard" and vim.api.nvim_win_get_config(0).relative ~= "" then
          vim.api.nvim_win_close(0, true)
        end
        require("dapui").open()
        if not controls.ready(dap) then return end
        if dap.session() or dap.configurations[vim.bo.filetype] then
          dap.continue()
        else
          -- Dashboard and debug panes have no source filetype.
          vim.ui.select(dap.configurations.cpp, {
            prompt = "Debug configuration",
            format_item = function(config) return config.name end,
          }, function(config)
            if config then dap.run(config, { filetype = "cpp" }) end
          end)
        end
      end, desc = "Open Debug UI / Start / Continue" },
      { "<leader>dO", controls.step("step_over"), desc = "Step Over" },
      { "<leader>di", controls.step("step_into"), desc = "Step Into" },
      { "<leader>do", controls.step("step_out"), desc = "Step Out" },
      { "<leader>dP", controls.pause, desc = "Pause" },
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
      local resume = { continue = true, next = true, stepIn = true, stepOut = true }
      dap.defaults.rgw_attach.auto_continue_if_many_stopped = false
      dap.listeners.on_session["gdb_detach_only"] = function(_, session)
        if not session or session.config.request ~= "attach" then
          return
        end
        local adapter = session.config.type
        if (adapter ~= "rgw_attach" and adapter ~= "gdb") or session.detach_only then
          return
        end
        session.detach_only = true
        local expected_close = false
        if adapter == "rgw_attach" then
          session.on_close.rgw_status = vim.schedule_wrap(function()
            if not expected_close and vim.v.exiting == vim.NIL then
              vim.notify("RGW debugger disconnected unexpectedly. Check :DapShowLog and journalctl --user -g 'Killed process'.", vim.log.levels.ERROR)
            end
          end)
        end
        local request = session.request
        session.request = function(self, command, args, callback)
          if command == "terminate" or command == "disconnect" then
            expected_close = true
            return request(self, "disconnect", { terminateDebuggee = false }, callback)
          end
          -- nvim-dap clears only the selected thread. GDB suppresses the
          -- continued event for explicit steps, leaving other threads stale.
          if adapter == "rgw_attach" and resume[command] and not (args and args.singleThread) then
            for _, thread in pairs(self.threads) do
              thread.stopped = false
            end
          end
          return request(self, command, args, callback)
        end
      end
      ui.setup()
      controls.install()
      require("config.rgw_stacks")()
      require("config.dap_breakpoints").pane(ui.elements.breakpoints, dap)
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
      -- Keep normal source stepping. If step-mode is manually enabled,
      -- resolve the newly entered object before DAP requests the stack.
      local lazy_symbols = [[
import gdb, re
def rgw_load(pattern):
    from gdb.dap.server import send_event
    send_event("rgwSymbols", {"name": pattern})
    gdb.execute("sharedlibrary " + re.escape(pattern) + "$", to_string=True)

def rgw_stop(event):
    if event.details.get("reason") == "end-stepping-range":
        lib = gdb.solib_name(gdb.newest_frame().pc())
        if lib and not any(obj.filename == lib for obj in gdb.objfiles()):
            rgw_load(lib)
    elif not getattr(rgw_stop, "attached", False):
        rgw_stop.attached = True
        # RGW itself is linked into radosgw. Resolve pending Ceph library
        # breakpoints without pulling in every transitive dependency.
        for directory, lib in [("/src/librados/", "librados.so.2"),
                               ("/src/common/", "libceph-common.so.2")]:
            if any(bp.pending and directory in (bp.location or "") for bp in gdb.breakpoints()):
                rgw_load(lib)

gdb.events.stop.connect(rgw_stop)
]]
      dap.listeners.before.event_rgwSymbols["rgw_attach"] = function(_, event)
        vim.notify("GDB loading symbols for " .. vim.fn.fnamemodify(event.name, ":t"))
      end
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
        -- Keep ptrace and breakpoint cleanup outside GDB's memory limit.
        local helper = vim.fn.stdpath("config") .. "/lua/config/rgw_attach.py"
        config.target = ("| /usr/bin/systemd-run --user --scope --quiet /usr/bin/python3 -I %s %d")
          :format(vim.fn.shellescape(helper), config.pid)
        config.pid = nil
        local adapter = {
          type = "executable",
          -- Keep the debugger's OOM domain separate from vstart and Neovim.
          command = "/usr/bin/systemd-run",
          args = {
            "--user", "--scope", "--quiet",
            "-p", "MemoryMax=8192M",
            "-p", "MemorySwapMax=512M",
            "/usr/bin/gdb",
            "-nx",
            "--quiet",
            "--interpreter=dap",
            "-iex",
            "set auto-load off",
            "-iex",
            "set sysroot /",
            -- Let gdbserver process pipe closure while the target is running.
            "-iex",
            "maint set target-non-stop on",
            "-iex",
            "set displaced-stepping off",
            "-iex",
            "set debuginfod enabled off",
            "-iex",
            "set auto-solib-add off",
            "-iex",
            "set step-mode off",
            "-iex",
            "python exec(" .. vim.json.encode(lazy_symbols) .. ")",
          },
          options = { initialize_timeout_sec = 120, disconnect_timeout_sec = 15 },
        }
        -- Reuse a matching index. Building one during attach can itself
        -- exhaust the scope, especially immediately after a Ceph rebuild.
        local notes = vim.fn.system({ "readelf", "-n", rgw })
        local id = notes:match("Build ID: (%x+)")
        if id and vim.uv.fs_stat((vim.env.XDG_CACHE_HOME or vim.fn.expand("~/.cache")) .. "/gdb/" .. id .. ".gdb-index") then
          vim.list_extend(adapter.args, { "-iex", "set index-cache enabled on" })
        end
        if config.lowMemory then
          vim.list_extend(adapter.args, {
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
          name = "RGW: attach to radosgw (sudo gdbserver)",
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
          name = "GDB: launch executable",
          type = "gdb",
          request = "launch",
          cwd = "${workspaceFolder}",
          program = function()
            local path = vim.fn.input("Executable: ", vim.fn.getcwd() .. "/", "file")
            local exe = vim.uv.fs_realpath(path)
            if exe and exe == vim.uv.fs_realpath(rgw) then
              vim.notify("Use vstart.sh and attach to the running RGW.", vim.log.levels.WARN)
              return dap.ABORT
            end
            return path ~= "" and path or dap.ABORT
          end,
        },
        {
          name = "GDB: attach to process",
          type = "gdb",
          request = "attach",
          pid = function()
            local pid = require("dap.utils").pick_process()
            local exe = vim.uv.fs_realpath(rgw)
            if type(pid) == "number" and exe and vim.uv.fs_readlink("/proc/" .. pid .. "/exe") == exe then
              vim.notify("Select RGW attach for crash-safe detach.", vim.log.levels.WARN)
              return dap.ABORT
            end
            return pid
          end,
        },
      }
      table.insert(
        configs,
        1,
        vim.tbl_extend("force", configs[1], {
          name = "RGW: Low Memory Attach (sudo gdbserver)",
          lowMemory = true,
        })
      )
      for _, ft in ipairs({ "c", "cpp" }) do
        dap.configurations[ft] = vim.list_extend(dap.configurations[ft] or {}, configs)
      end
    end,
  },
}

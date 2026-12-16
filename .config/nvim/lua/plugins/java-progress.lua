return {
  {
    "folke/noice.nvim",
    opts = function(_, opts)
      table.insert(opts.routes, 1, {
        filter = {
          event = "lsp",
          kind = "progress",
          cond = function(message)
            local progress = message.opts.progress or {}
            if progress.client ~= "jdtls" then
              return false
            end
            for _, text in ipairs({ progress.title or "", progress.message or "" }) do
              text = text:lower()
              if text:match("^publish") or text:match("^valid") then
                return true
              end
            end
            return false
          end,
        },
        opts = { skip = true },
      })
    end,
  },
}
